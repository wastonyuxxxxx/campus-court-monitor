(function () {
  const send = async (message) => {
    try {
      return await chrome.runtime.sendMessage({ ...message, url: location.href });
    } catch {
      return false;
    }
  };

  function normalizedText(value) {
    return (value || "").replace(/\s+/g, " ").trim();
  }

  function parseCalendar() {
    const lists = Array.from(document.querySelectorAll("dl")).map((element, index) => {
      const children = Array.from(element.children);
      return {
        index,
        headers: children
          .filter((child) => child.tagName === "DT")
          .map((child) => normalizedText(child.innerText)),
        cells: children
          .filter((child) => child.tagName === "DD")
          .map((child) => normalizedText(child.innerText))
      };
    });

    const timeColumn = lists.find((item) => item.headers.some((header) => header.includes("时段")));
    if (!timeColumn || timeColumn.cells.length === 0) return null;

    const days = lists
      .filter((item) => item.headers.some((header) => /\d{4}-\d{2}-\d{2}/.test(header)))
      .map((item) => {
        const match = item.headers.join(" ").match(/\d{4}-\d{2}-\d{2}/);
        return match ? { date: match[0], cells: item.cells } : null;
      })
      .filter(Boolean);

    if (days.length === 0) return null;
    if (days.some((day) => day.cells.length !== timeColumn.cells.length)) {
      return { error: "日历日期列和时段数量不一致" };
    }

    return { times: timeColumn.cells, days };
  }

  const visible = (el) => el.getClientRects().length && getComputedStyle(el).visibility === "visible";
  const label = (el) => normalizedText(el.innerText).replace(/\s/g, "");
  function findNotice() {
    const headings = [...document.querySelectorAll("h1,h2,h3,[role=heading],.n-card-header__main")]
      .filter(el => visible(el) && label(el) === "阅读须知");
    if (!headings.length) return null;
    const modal = headings[0].closest(".z_modal");
    if (!modal || document.querySelectorAll(".z_modal .z_modal_cont .introduce_ref1.editor_common_style").length !== 1 ||
        [...document.querySelectorAll(".z_modal")].filter(visible).length !== 1) return {};
    const body = modal.querySelector(".z_modal_cont .introduce_ref1.editor_common_style");
    const buttons = [...modal.querySelectorAll(".btns button")].filter(visible);
    if (!body || !visible(body) || buttons.length !== 2 || label(buttons[0]) !== "返回" ||
        !/^(?:\d+s后)?确定$/.test(label(buttons[1])) || body.contains(buttons[1])) return {};
    return { body, button: buttons[1] };
  }

  function signature(body) {
    // External media may change while its markup stays identical.
    if (!body || !normalizedText(body.innerText) ||
        body.querySelector("img,video,audio,iframe,object,embed,canvas,svg,form,input,button,style,script") ||
        /url\s*\(/i.test(body.innerHTML)) return "";
    return JSON.stringify([body.innerHTML, body.innerText]);
  }

  async function fingerprint(value) {
    if (!value) return "";
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
    return [...new Uint8Array(bytes)].map(n => n.toString(16).padStart(2, "0")).join("");
  }

  function ready(button) {
    return button && label(button) === "确定" && !button.matches(":disabled,[aria-disabled=true],.n-button--disabled")
      && getComputedStyle(button).pointerEvents !== "none";
  }

  // The worker accepts this event only from the review tab opened by the user.
  document.addEventListener("click", async (event) => {
    if (!event.isTrusted || document.hidden) return;
    const notice = findNotice();
    if (!ready(notice?.button) || !notice.button.contains(event.target)) return;
    const digest = await fingerprint(signature(notice.body));
    for (let i = 0; i < 15; i++) {
      await new Promise(resolve => setTimeout(resolve, 200));
      if (!findNotice()) {
        await send({ type: "NOTICE_REVIEWED", digest });
        return;
      }
    }
  }, true);

  const started = Date.now();
  let clicked = 0;
  let lastHeartbeat = 0;
  let waitingFor = "";
  let calendarSeen = 0;
  async function scan() {
    const elapsed = Date.now() - started;
    const notice = findNotice();
    const data = parseCalendar();
    if (notice) {
      if (Date.now() - lastHeartbeat > 10000) {
        lastHeartbeat = Date.now();
        await send({ type: "NOTICE_WAIT" });
      }
      if (elapsed < 1000) return false;
      const value = signature(notice.body);
      if (value && !clicked && document.hidden && elapsed < 90000) {
        if (!ready(notice.button) && /^\d+s后确定$/.test(label(notice.button))) {
          if (waitingFor === value) return false;
          if (await send({ type: "CAN_CONFIRM", digest: await fingerprint(value) })) {
            waitingFor = value;
            return false;
          }
        }
        if (ready(notice.button)) {
          const digest = await fingerprint(value);
          if (await send({ type: "CAN_CONFIRM", digest })) {
            const current = findNotice();
            if (document.hidden && current?.button === notice.button && ready(current.button) &&
                signature(current.body) === value) {
              clicked = Date.now();
              current.button.click();
              return false;
            }
          }
        }
      }
      if (clicked && Date.now() - clicked < 3000) return false;
      if (!data?.days && elapsed < 3000) return false;
      await send({ type: "NOTICE_REQUIRED", data: data?.days ? data : null });
      return true;
    }
    if (data?.days) {
      if (!calendarSeen) calendarSeen = Date.now();
      if (Date.now() - calendarSeen < 500) return false;
      await send({ type: "CALENDAR_DATA", data });
      return true;
    }
    if (elapsed > 22000 && Date.now() - clicked > 15000) {
      await send({ type: "CALENDAR_ERROR", error: data?.error || "周历未加载，请检查登录状态或网络" });
      return true;
    }
    return false;
  }
  async function tick() {
    try {
      if (!await scan()) setTimeout(tick, 400);
    } catch {
      await send({ type: "CALENDAR_ERROR", error: "无法识别周历或须知，请查看页面" });
    }
  }
  tick();
})();
