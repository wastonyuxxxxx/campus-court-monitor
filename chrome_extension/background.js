importScripts("config.js", "booking-tabs.js");

const BACKGROUND_API_VERSION = 4;
const CONFIG = globalThis.TENNIS_MONITOR_CONFIG;
const VENUE_BY_NAME = new Map(CONFIG.venues.map((venue) => [venue.name, venue]));
const DEFAULT_SETTINGS = {
  autoEnabled: true,
  venues: CONFIG.venues
    .map((venue) => venue.name)
    .filter((name) => name !== "张江学生活动中心-网球"),
  weekdays: CONFIG.weekdays.map((day) => day.value),
  startTime: "",
  endTime: "",
  rushStartTime: "06:30",
  rushEndTime: "07:30",
  rushIntervalSeconds: 30,
  regularIntervalMinutes: 30
};

let pollInFlight = false;
const pendingReads = new Map();

async function getSettings() {
  const { settings } = await chrome.storage.local.get("settings");
  if (!settings) return { ...DEFAULT_SETTINGS };
  const normalized = { ...DEFAULT_SETTINGS, ...settings };
  if (typeof settings.autoEnabled !== "boolean") {
    // Migrate the previous monitor switch to the new automatic-check switch.
    normalized.autoEnabled = settings.enabled === true;
  }
  delete normalized.enabled;
  delete normalized.intervalMinutes;
  delete normalized.rushIntervalMinutes;
  return normalized;
}

function validSettings(settings) {
  const allowed = new Set(CONFIG.venues.map((venue) => venue.name));
  const noTimeFilter = settings.startTime === "" && settings.endTime === "";
  const start = /^\d{2}:\d{2}$/.test(settings.startTime) ? settings.startTime : "";
  const end = /^\d{2}:\d{2}$/.test(settings.endTime) ? settings.endTime : "";
  const rushStart = /^\d{2}:\d{2}$/.test(settings.rushStartTime) ? settings.rushStartTime : "";
  const rushEnd = /^\d{2}:\d{2}$/.test(settings.rushEndTime) ? settings.rushEndTime : "";
  return (
    typeof settings.autoEnabled === "boolean" &&
    Array.isArray(settings.venues) &&
    settings.venues.length > 0 &&
    settings.venues.every((name) => allowed.has(name)) &&
    Array.isArray(settings.weekdays) &&
    settings.weekdays.every((day) => Number.isInteger(day) && day >= 0 && day <= 6) &&
    (noTimeFilter || (start && end && start < end)) &&
    rushStart && rushEnd && rushStart < rushEnd &&
    Number.isInteger(settings.rushIntervalSeconds) && settings.rushIntervalSeconds >= 30 && settings.rushIntervalSeconds <= 600 &&
    Number.isInteger(settings.regularIntervalMinutes) && settings.regularIntervalMinutes >= 1 && settings.regularIntervalMinutes <= 180
  );
}

async function getStatus() {
  const stored = await chrome.storage.local.get([
    "lastCheck",
    "previousAvailability",
    "lastError", "issue", "lastSuccess", "failures", "approvedNotices"
  ]);
  const settings = await getSettings();
  const now = new Date();
  const openSlots = [];
  for (const [key, available] of Object.entries(stored.previousAvailability || {})) {
    if (available !== true) continue;
    const [venue, date, time] = key.split("|");
    const target = VENUE_BY_NAME.get(venue);
    if (!target || !settings.venues.includes(venue)) continue;
    if (!date || !time || !isWithinSettings(date, time, settings, now)) continue;
    openSlots.push({ venue, date, time, url: target.url });
  }
  openSlots.sort((a, b) => formatSlot(a).localeCompare(formatSlot(b)) || a.venue.localeCompare(b.venue, "zh-CN"));
  return {
    apiVersion: BACKGROUND_API_VERSION,
    settings,
    lastCheck: stored.lastCheck || null,
    openSlots,
    lastError: stored.lastError || "",
    issue: stored.issue,
    lastSuccess: stored.lastSuccess,
    failures: stored.failures || 0,
    remembersNotice: Object.keys(stored.approvedNotices || {}).length > 0,
    nextCheck: settings.autoEnabled ? (await chrome.alarms.get("tennis-poll"))?.scheduledTime : null,
    checking: pollInFlight
  };
}

async function notify(title, message, id = "tennis-" + Date.now()) {
  await chrome.notifications.create(id, {
    type: "basic",
    iconUrl: chrome.runtime.getURL("icon.png"),
    title,
    message,
    priority: 2
  }).catch(console.warn);
}

function readVenue(tabId, venue) {
  const target = VENUE_BY_NAME.get(venue);
  if (!target) return Promise.reject(new Error("配置中包含未知场馆"));

  return new Promise((resolve, reject) => {
    const expire = () => {
      pendingReads.delete(tabId);
      reject(new Error("页面超时，请检查网络或登录状态"));
    };
    let timeout = setTimeout(expire, 27000);

    pendingReads.set(tabId, {
      venue,
      url: target.url,
      extend() {
        clearTimeout(timeout);
        timeout = setTimeout(expire, 27000);
      },
      resolve(data) {
        clearTimeout(timeout);
        pendingReads.delete(tabId);
        resolve(data);
      },
      reject(error) {
        clearTimeout(timeout);
        pendingReads.delete(tabId);
        reject(error);
      }
    });

    const navigation = usingBinding && boundPageUrl === target.url
      ? chrome.tabs.reload(tabId)
      : chrome.tabs.update(tabId, { url: target.url });
    const request = pendingReads.get(tabId);
    navigation.catch((error) => {
      const pending = pendingReads.get(tabId);
      if (pending === request) pending.reject(error);
    });
  });
}

function slotStart(dateText, timeText) {
  const [year, month, day] = dateText.split("-").map(Number);
  const [hour, minute] = timeText.split(":").map(Number);
  return new Date(year, month - 1, day, hour, minute, 0, 0);
}

function isWithinSettings(dateText, timeText, settings, now) {
  const start = slotStart(dateText, timeText);
  if (Number.isNaN(start.getTime()) || start <= now) return false;
  if (settings.weekdays.length && !settings.weekdays.includes(start.getDay())) return false;
  if (settings.startTime && (timeText < settings.startTime || timeText >= settings.endTime)) return false;
  return true;
}

function formatSlot(slot) {
  return `${slot.date} ${slot.time}`;
}

function nextAutoCheckAt(now, settings) {
  const today = new Date(now);
  const rushStart = new Date(today);
  const [startHour, startMinute] = settings.rushStartTime.split(":").map(Number);
  rushStart.setHours(startHour, startMinute, 0, 0);
  const rushEnd = new Date(today);
  const [endHour, endMinute] = settings.rushEndTime.split(":").map(Number);
  rushEnd.setHours(endHour, endMinute, 0, 0);
  const inRushWindow = now >= rushStart && now < rushEnd;
  const intervalMs = inRushWindow
    ? settings.rushIntervalSeconds * 1_000
    : settings.regularIntervalMinutes * 60_000;
  let next = new Date(now.getTime() + intervalMs);

  if (inRushWindow && next > rushEnd) next = rushEnd;
  if (!inRushWindow) {
    const upcomingRushStart = new Date(rushStart);
    if (now >= rushStart) upcomingRushStart.setDate(upcomingRushStart.getDate() + 1);
    if (next > upcomingRushStart) next = upcomingRushStart;
  }
  return next;
}

async function scheduleNextAutoCheck(base = new Date(), failures = 0) {
  const settings = await getSettings();
  if (!settings.autoEnabled) return chrome.alarms.clear("tennis-poll");
  const now = new Date();
  let next = nextAutoCheckAt(base, settings);
  if (next <= now) next = nextAutoCheckAt(now, settings);
  // Keep the normal cadence as an upper bound on recovery latency.
  const retry = Date.now() + Math.min(30, 2 ** (failures - 1)) * 60000;
  const when = failures ? Math.min(next.getTime(), retry) : next.getTime();
  await chrome.alarms.create("tennis-poll", { when });
}

async function badge(text, color) {
  await Promise.all([
    chrome.action.setBadgeText({ text }),
    chrome.action.setBadgeBackgroundColor({ color })
  ]).catch(console.warn);
}

const ALERT = "tennis-issue";
async function recordIssue(issue, message) {
  await badge("!", "#b42318");
  const { failures = 0, issue: old, alertedAt = 0 } = await chrome.storage.local.get(
    ["failures", "issue", "alertedAt"]
  );
  const changed = old?.kind !== issue.kind || (issue.kind === "notice" && old.venue !== issue.venue);
  const alert = changed || Date.now() - alertedAt >= 3600000;
  const count = changed ? 1 : failures + 1;
  await chrome.storage.local.set({
    issue, failures: count, lastError: message, alertedAt: alert ? Date.now() : alertedAt
  });
  if (alert) {
    const notice = issue.kind === "notice";
    if (issue.kind === "binding") {
      await notify("请重新指定网球场监控页", "打开扩展选择预约页，或恢复自动建页。", ALERT);
    } else await notify(notice ? "有新的网球场须知待核对" : "网球场检查异常",
      notice ? issue.venue + "：点击查看。亲自确认后，扩展将记住可核对的版本。"
        : message.slice(0, 95) + "。点击查看预约页，或在扩展中重试。", ALERT);
  }
  return count;
}

async function reportCrash(error) {
  console.warn(error);
  try {
    return await recordIssue({ kind: "system" }, error.message || "检查中断");
  } catch (storageError) {
    console.warn(storageError);
    await notify("网球场监控异常", "无法保存监控状态，请打开扩展检查。", ALERT);
    return 1;
  }
}

// Never navigate an old tab ID from another browser session or a tab the user took over.
let monitorId = null;
let boundPageUrl;
function releaseTab(id) {
  if (id !== monitorId) return;
  monitorId = null;
  chrome.storage.session.remove("monitorId").catch(console.warn);
  pendingReads.get(id)?.reject(usingBinding
    ? new BindingWait("指定页已关闭或切到前台")
    : new Error("后台标签页已关闭或被切换"));
}
chrome.tabs.onActivated.addListener(({ tabId }) => {
  releaseTab(tabId);
  resumeBoundCheck().catch(console.warn);
});
chrome.tabs.onRemoved.addListener(async id => {
  releaseTab(id);
  const { boundTab } = await chrome.storage.session.get("boundTab");
  if (id !== boundTab?.id) return;
  await chrome.storage.session.remove("boundTab");
  if ((await getSettings()).autoEnabled && !pollInFlight) runPoll().catch(reportCrash);
});

async function monitorTab() {
  if (usingBinding) {
    const binding = await getBinding();
    if (!binding || binding.missing || binding.id !== monitorId || binding.active) {
      throw new BindingWait("指定页暂不可用");
    }
    boundPageUrl = binding.url;
    return binding.id;
  }
  if (monitorId !== null) {
    const tab = await chrome.tabs.get(monitorId).catch(() => null);
    if (tab && !tab.active && tab.id === monitorId) return monitorId;
  }
  const tab = await chrome.tabs.create({ url: "about:blank", active: false });
  if (tab.active) throw new Error("无法创建后台标签页");
  monitorId = tab.id;
  await chrome.storage.session.set({ monitorId });
  if (monitorId !== tab.id) throw new Error("后台标签页已切换");
  return monitorId;
}

async function closeMonitorTab() {
  if (usingBinding) {
    usingBinding = false;
    monitorId = null;
    return;
  }
  const id = monitorId;
  if (id === null) return;
  const tab = await chrome.tabs.get(id).catch(() => null);
  if (id !== monitorId) return;
  monitorId = null;
  if (tab && !tab.active) await chrome.tabs.remove(id).catch(console.warn);
  await chrome.storage.session.remove("monitorId");
}

async function checkVenues(settings, manual, now) {
  const errors = [];
  const newlyAvailable = [];
  const current = {};
  const { previousAvailability = {} } = await chrome.storage.local.get("previousAvailability");
  let issue;
  let failedVenue;
  let reported = false;
  for (const [key, value] of Object.entries(previousAvailability)) {
    const [venue, date, time] = key.split("|");
    if (settings.venues.includes(venue) && date && time && isWithinSettings(date, time, settings, now)) {
      current[key] = value;
    }
  }
  for (const venue of settings.venues) {
    if (!manual && !(await getSettings()).autoEnabled) return 0;
    try {
      const result = await readVenue(await monitorTab(), venue);
      if (result.notice) {
        issue ||= { kind: "notice", venue };
        errors.push(venue + "：请核对阅读须知");
      }
      if (result.notice && !reported) {
        await recordIssue(issue, errors.join("；"));
        reported = true;
      }
      const calendar = result.data;
      if (!calendar) continue;
      const prefix = venue + "|";
      for (const key of Object.keys(current)) {
        if (key.startsWith(prefix)) delete current[key];
      }
      calendar.days.forEach((day) => {
        day.cells.forEach((rawStatus, index) => {
          const interval = calendar.times[index] || "";
          const time = interval.split("-", 1)[0].trim();
          if (!/^\d{2}:\d{2}$/.test(time)) return;
          if (!isWithinSettings(day.date, time, settings, now)) return;
          const key = `${venue}|${day.date}|${time}`;
          const available = rawStatus.startsWith("可预约");
          current[key] = available;
          if (available && previousAvailability[key] !== true) {
            newlyAvailable.push({ venue, date: day.date, time });
          }
        });
      });
    } catch (error) {
      if (error instanceof BindingWait) throw error;
      failedVenue ||= venue;
      errors.push(venue + "：" + (error.message || "读取失败"));
    }
  }

  const lastCheck = new Date().toISOString();
  await chrome.storage.local.set({ previousAvailability: current, lastCheck });
  if (newlyAvailable.length) {
    const lines = newlyAvailable.slice(0, 4).map((slot) => slot.venue + " " + formatSlot(slot));
    if (newlyAvailable.length > 4) lines.push("另有 " + (newlyAvailable.length - 4) + " 个场次");
    await notify("网球场有空场", lines.join("；"));
  }
  if (errors.length) {
    if (!reported) return recordIssue({ kind: "read", venue: failedVenue }, errors.join("；"));
    await chrome.storage.local.set({ lastError: errors.join("；") });
    return failedVenue ? (await chrome.storage.local.get("failures")).failures : 0;
  }
  const { issue: old } = await chrome.storage.local.get("issue");
  await chrome.storage.local.set({ lastSuccess: lastCheck, issue: null, failures: 0, lastError: "" });
  const open = Object.values(current).filter(Boolean).length;
  await badge(open ? String(open) : "", "#167d55");
  if (old) {
    await chrome.notifications.clear(ALERT).catch(console.warn);
    await notify("网球场检查已恢复", "已成功读取所选的 " + settings.venues.length + " 个场馆。");
  }
  return 0;
}

let recheck = false;
async function runPoll({ manual = false } = {}) {
  if (pollInFlight) return false;
  pollInFlight = true;
  const start = new Date();
  let retry = 0;
  try {
    const settings = await getSettings();
    if (!manual && !settings.autoEnabled) return false;
    await chrome.storage.session.set({ running: true });
    await prepareMonitor();
    await chrome.storage.session.remove("waitingForTab");
    retry = await checkVenues(settings, manual, start);
  } catch (error) {
    if (error instanceof BindingWait) {
      const binding = await getBinding();
      if (binding?.missing) {
        await recordIssue({ kind: "binding" }, "指定页已关闭或离开预约系统，请在扩展中重新指定");
      } else if (binding?.active) {
        await chrome.storage.session.set({ waitingForTab: true });
        await badge("Ⅱ", "#99560a");
      } else {
        recheck = true;
      }
    } else retry = await reportCrash(error);
  } finally {
    try {
      await closeMonitorTab();
      await scheduleNextAutoCheck(start, retry);
    } catch (error) {
      await reportCrash(error);
    } finally {
      await chrome.storage.session.set({ running: false }).catch(console.warn);
      pollInFlight = false;
      if (recheck) {
        recheck = false;
        runPoll().catch(reportCrash);
      }
    }
  }
  return true;
}

// Independent periodic alarm survives a lost one-shot alarm or a terminated worker.
async function ensureSchedule(start = false) {
  const { autoEnabled } = await getSettings();
  if (!autoEnabled) {
    await chrome.alarms.clear("tennis-poll");
    await chrome.alarms.clear("tennis-watch");
    await chrome.storage.session.remove("waitingForTab");
    return;
  }
  if (!(await chrome.alarms.get("tennis-watch"))) {
    await chrome.alarms.create("tennis-watch", { periodInMinutes: 1 });
  }
  if (pollInFlight) return;
  const { running, monitorId: abandoned } = await chrome.storage.session.get(["running", "monitorId"]);
  if (running && !pollInFlight) {
    if (Number.isInteger(abandoned)) {
      const tab = await chrome.tabs.get(abandoned).catch(() => null);
      if (tab && !tab.active && CONFIG.venues.some(v => v.url === tab.url)) {
        await chrome.tabs.remove(abandoned).catch(console.warn);
      }
      await chrome.storage.session.remove("monitorId");
    }
    await recordIssue({ kind: "system" }, "上一轮后台检查中断，正在重新检查");
  }
  const alarm = await chrome.alarms.get("tennis-poll");
  if (start || running || !alarm || alarm.scheduledTime < Date.now() - 60000) {
    runPoll().catch(reportCrash);
  }
}

chrome.runtime.onInstalled.addListener(() => ensureSchedule(true).catch(reportCrash));
chrome.runtime.onStartup.addListener(() => ensureSchedule(true).catch(reportCrash));
chrome.alarms.onAlarm.addListener(({ name }) => {
  if (name === "tennis-watch") ensureSchedule().catch(reportCrash);
  if (name === "tennis-poll") runPoll().catch(reportCrash);
});

async function openIssue() {
  const { issue } = await chrome.storage.local.get("issue");
  if (issue?.kind === "binding") {
    if (chrome.action.openPopup) await chrome.action.openPopup();
    return;
  }
  const target = VENUE_BY_NAME.get(issue?.venue);
  await openBooking(target?.url || HOME, issue?.kind === "notice");
}

async function rememberNotice(sender, digest) {
  const { review } = await chrome.storage.session.get("review");
  if (!review || sender.tab.id !== review.tabId || bookingPage(sender.url)?.target !== review.url) return;
  const venue = CONFIG.venues.find(v => v.url === review.url);
  if (!venue) return;
  if (/^[0-9a-f]{64}$/.test(digest)) {
    const { approvedNotices = {} } = await chrome.storage.local.get("approvedNotices");
    approvedNotices[venue.name] = digest;
    await chrome.storage.local.set({ approvedNotices });
  }
  await chrome.storage.session.remove("review");
  if (pollInFlight) recheck = true;
  else await runPoll();
}

async function canConfirm(pending, tabId, digest) {
  if (!/^[0-9a-f]{64}$/.test(digest)) return false;
  const { approvedNotices = {} } = await chrome.storage.local.get("approvedNotices");
  const known = approvedNotices[pending.venue];
  if (known ? known !== digest : !Object.values(approvedNotices).includes(digest)) return false;
  const tab = await chrome.tabs.get(tabId);
  return !tab.active && monitorId === tabId && pendingReads.get(tabId) === pending;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.tab && sender.url?.startsWith("https://")) {
    if (sender.frameId !== 0) return;
    const tabId = sender.tab.id;
    if (message.type === "NOTICE_REVIEWED") {
      rememberNotice(sender, message.digest).catch(reportCrash);
      return;
    }
    const pending = pendingReads.get(tabId);
    if (!pending || sender.url !== pending.url || message.url !== pending.url) {
      if (message.type === "CAN_CONFIRM") sendResponse(false);
      return;
    }
    if (message.type === "NOTICE_WAIT") pending.extend();
    if (message.type === "CAN_CONFIRM") {
      canConfirm(pending, tabId, message.digest).then(sendResponse, () => sendResponse(false));
      return true;
    }
    if (message.type === "CALENDAR_ERROR") pending.reject(new Error(message.error || "读取周历失败"));
    if (message.type === "CALENDAR_DATA" || message.type === "NOTICE_REQUIRED") {
      pending.resolve({ data: message.data, notice: message.type === "NOTICE_REQUIRED" });
    }
    return;
  }

  if (!sender.url?.startsWith(chrome.runtime.getURL("popup.html"))) return;
  if (["TAB_PANEL", "CLOSE_TAB", "SELECT_MONITOR", "LOCATE_TAB", "OPEN_VENUE"].includes(message.type)) {
    (async () => {
      if (message.type === "SELECT_MONITOR") await selectMonitor(message.id, message.target);
      if (message.type === "CLOSE_TAB") await closeBookingTab(message.id, message.url);
      if (message.type === "LOCATE_TAB") await locateTab(message.id, message.target);
      if (message.type === "OPEN_VENUE") {
        const venue = VENUE_BY_NAME.get(message.venue);
        if (!venue && message.venue) throw new Error("未知场馆");
        await openBooking(venue?.url || HOME);
      }
      return { ok: true, ...await tabPanel() };
    })().then(sendResponse, error => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message.type === "OPEN_ISSUE") {
    openIssue().then(() => sendResponse(true), () => sendResponse(false));
    return true;
  }
  if (message.type === "FORGET_NOTICE") {
    Promise.all([chrome.storage.local.remove("approvedNotices"), chrome.storage.session.remove("review")])
      .then(() => sendResponse(true), () => sendResponse(false));
    return true;
  }

  if (message.type === "GET_STATE") {
    ensureSchedule().then(getStatus).then(sendResponse, () => sendResponse(null));
    return true;
  }

  if (message.type === "SAVE_SETTINGS") {
    if (!validSettings(message.settings)) {
      sendResponse({ ok: false, error: "请检查场馆、星期、时段和自动检查设置。" });
      return;
    }
    getSettings().then(async (previous) => {
      const settings = { ...message.settings };
      await chrome.storage.local.set({ settings });
      if (settings.autoEnabled && previous.autoEnabled) await scheduleNextAutoCheck();
      await ensureSchedule(!previous.autoEnabled && settings.autoEnabled);
      if (!settings.autoEnabled) {
        await badge("", "#167d55");
        await chrome.notifications.clear(ALERT);
      }
      sendResponse({ ok: true });
    }).catch((error) => sendResponse({ ok: false, error: error.message || "设置保存失败。" }));
    return true;
  }

  if (message.type === "MANUAL_CHECK") {
    getBinding().then(binding => {
      if (binding?.active || binding?.missing) {
        sendResponse({ ok: false, error: binding.active ? "请切到同一窗口的其他标签，再点立即检查。" : "请先重新指定监控页。" });
        return;
      }
      const started = !pollInFlight;
      if (started) runPoll({ manual: true }).catch(reportCrash);
      sendResponse({ ok: true, started });
    }).catch(() => sendResponse({ ok: false, error: "无法读取监控页" }));
    return true;
  }
});

chrome.notifications.onClicked.addListener((id) => {
  if (id === ALERT) openIssue().catch(console.warn);
  else openBooking(HOME).catch(console.warn);
});
