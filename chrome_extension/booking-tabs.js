// Only inspect campus booking pages. Tab IDs are valid within one Chrome session.
const HOME = "https://booking.fudan.edu.cn/reservation/fe/site/special/special?id=48";
const SITE = "https://booking.fudan.edu.cn/reservation/fe/";
function bookingPage(url) {
  if (!url?.startsWith(SITE)) return null;
  const u = new URL(url);
  const id = u.searchParams.get("id");
  const path = u.pathname.replace(/\/$/, "");
  if (path.endsWith("/site/reservationInfo")) {
    const venue = CONFIG.venues.find(v => new URL(v.url).searchParams.get("id") === id);
    if (venue) return { name: venue.name, target: venue.url };
  }
  if (path.endsWith("/site/special/special") && id === "48") return { name: "网球场馆列表", target: HOME };
  return { name: "复旦预约平台" };
}

function usablePage(tab) {
  if (!tab || tab.incognito || (tab.pendingUrl && tab.url !== tab.pendingUrl)) return null;
  return bookingPage(tab.url);
}

async function bookingTabs() {
  const [tabs, win] = await Promise.all([
    chrome.tabs.query({ url: SITE + "*", windowType: "normal" }),
    chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => null)
  ]);
  return tabs.flatMap(tab => {
    const page = usablePage(tab);
    if (!page) return [];
    return [{
      id: tab.id, url: tab.url, windowId: tab.windowId, position: tab.index + 1,
      current: tab.windowId === win?.id, active: tab.active,
      ...page, name: page.target ? page.name : (tab.title || page.name).slice(0, 32)
    }];
  }).sort((a,b) => b.current - a.current || a.windowId - b.windowId || a.position - b.position);
}

async function getBinding() {
  const { useBoundTab } = await chrome.storage.local.get("useBoundTab");
  if (!useBoundTab) return null;
  const { boundTab } = await chrome.storage.session.get("boundTab");
  if (!boundTab) return { missing: true };
  const tab = await chrome.tabs.get(boundTab.id).catch(() => null);
  const page = usablePage(tab);
  // A redirect away from the booking system must never be overwritten.
  if (!page || (tab.url !== boundTab.original && !CONFIG.venues.some(v => v.url === tab.url))) {
    return { missing: true, id: boundTab.id };
  }
  return { id: tab.id, active: tab.active, windowId: tab.windowId, url: tab.url };
}

async function tabPanel() {
  const [tabs, binding] = await Promise.all([bookingTabs(), getBinding()]);
  return { tabs, binding, monitor: monitorId, checking: pollInFlight };
}

async function selectMonitor(id, target) {
  if (id === null) {
    await chrome.storage.local.remove("useBoundTab");
    await chrome.storage.session.remove("boundTab");
  } else {
    const tab = await chrome.tabs.get(id);
    const page = usablePage(tab);
    if (!page || page.target !== target || (id === monitorId && !usingBinding)) {
      throw new Error("页面已变化，请刷新列表后重选");
    }
    await chrome.storage.session.set({ boundTab: { id, original: tab.url } });
    await chrome.storage.local.set({ useBoundTab: true });
  }
  await chrome.storage.session.remove("waitingForTab");
  if (pollInFlight) {
    recheck = true;
    pendingReads.get(monitorId)?.reject(new BindingWait("已切换监控页"));
  } else if ((await getSettings()).autoEnabled) {
    runPoll().catch(reportCrash);
  }
}

async function closeBookingTab(id, url) {
  const tab = await chrome.tabs.get(id);
  if (!usablePage(tab) || tab.url !== url) throw new Error("页面已变化，未关闭，请重新选择");
  await chrome.tabs.remove(id);
}

async function locateTab(id, target) {
  const tab = await chrome.tabs.get(id);
  const page = usablePage(tab);
  if (!page || (target && target !== page.target)) throw new Error("预约页已变化，请刷新列表");
  await chrome.tabs.update(id, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
}

// User-initiated navigation only. Leave unrelated pages and the rotating monitor alone.
async function openBooking(url, review = false) {
  const { tabs, binding } = await tabPanel();
  const match = tabs.find(t => t.target === url && t.id !== binding?.id && t.id !== monitorId)
    || tabs.find(t => t.target === url && t.id === binding?.id && !binding.missing && t.id !== monitorId);
  if (match) {
    if (review) await chrome.storage.session.set({ review: { tabId: match.id, url } });
    await locateTab(match.id, url);
    return;
  }
  const tab = await chrome.tabs.create({ url: review ? "about:blank" : url, active: true });
  if (review) {
    await chrome.storage.session.set({ review: { tabId: tab.id, url } });
    await chrome.tabs.update(tab.id, { url });
  }
}

class BindingWait extends Error {}
let usingBinding = false;
async function prepareMonitor() {
  const binding = await getBinding();
  if (!binding) return;
  if (binding.missing) throw new BindingWait("指定页已关闭或离开预约系统，请重新指定监控页");
  if (binding.active) throw new BindingWait("监控页正在显示，切到同窗口的其他标签后继续");
  usingBinding = true;
  monitorId = binding.id;
}

async function resumeBoundCheck() {
  const { waitingForTab } = await chrome.storage.session.get("waitingForTab");
  if (!waitingForTab || !(await getSettings()).autoEnabled) return;
  const binding = await getBinding();
  if (!binding || binding.active || binding.missing) return;
  if (pollInFlight) recheck = true;
  else runPoll().catch(reportCrash);
}
