/* Injected by Mikuchin Android WebView client at runtime. frontend/web on disk remains untouched. */
(function () {
  "use strict";
  if (window.__mikuchinAndroidShellLoaded) return;
  window.__mikuchinAndroidShellLoaded = true;

  // Enforce original light theme
  try {
    localStorage.setItem("strata.theme", "light");
  } catch {}
  document.documentElement.dataset.theme = "light";

  const tr = (zh, en, ja) => {
    const lang = document.documentElement.lang;
    return lang === "en-US" ? en : lang === "ja-JP" ? ja : zh;
  };
  // The live web header is authoritative, including hidden capability-gated tabs.
  // Clone its icons and translated names instead of keeping a second list of features.
  function webTabs() {
    return Array.from(document.querySelectorAll(".st-header .st-tab[data-tab]"))
      .filter(b => b.dataset.tab !== "chat" && !b.hidden &&
        document.getElementById(b.getAttribute("aria-controls") || "view-" + b.dataset.tab));
  }
  function tabLabel(b) { return b.textContent.trim() || b.dataset.tab; }
  function syncDrawerNav() {
    const nav = document.getElementById("mk-android-drawer-nav");
    if (!nav) return;
    const sources = webTabs();
    // Keep the original Settings / Monitor ordering in the compact drawer.
    const settings = sources.findIndex(b => b.dataset.tab === "settings");
    const monitor = sources.findIndex(b => b.dataset.tab === "monitor");
    if (settings > monitor && monitor >= 0) {
      const [entry] = sources.splice(settings, 1);
      sources.splice(monitor, 0, entry);
    }
    const signature = JSON.stringify(sources.map(b => [b.dataset.tab, tabLabel(b)]));
    if (nav.dataset.signature !== signature) {
      nav.dataset.signature = signature;
      nav.replaceChildren(...sources.map(source => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "mk-android-nav-btn";
        btn.dataset.targetTab = source.dataset.tab;
        const icon = source.querySelector("svg");
        if (icon) btn.append(icon.cloneNode(true));
        const label = document.createElement("span");
        label.dataset.i18nIgnore = "";
        label.textContent = tabLabel(source);
        btn.append(label);
        btn.onclick = () => {
          if (!source.hidden && typeof showTab === "function") showTab(source.dataset.tab);
          setDrawerOpen(false);
          updateTopBarAndNav();
        };
        return btn;
      }));
      nav.style.setProperty("--mk-nav-count", String(Math.max(1, sources.length)));
    }
    nav.setAttribute("aria-label", tr("功能导航", "Navigation", "機能ナビゲーション"));
  }

  function setDrawerOpen(open) {
    const sidebar = document.getElementById("session-sidebar");
    const backdrop = document.getElementById("session-backdrop");
    const ctrlBtn = document.getElementById("mk-android-ctrl-btn");
    if (!sidebar || !backdrop) return;
    sidebar.hidden = false;
    sidebar.classList.remove("collapsed");
    sidebar.classList.toggle("mobile-open", open);
    backdrop.hidden = !open;
    if (ctrlBtn) ctrlBtn.setAttribute("aria-expanded", String(open));
  }

  function updateTopBarAndNav() {
    document.documentElement.dataset.theme = "light";
    const activeTab = typeof tab !== "undefined" ? tab : "chat";
    document.body.dataset.activeTab = activeTab;
    syncDrawerNav();
    const titleEl = document.getElementById("mk-android-title");
    const history = document.querySelector("#mk-android-ctrl-btn span");
    if (history) history.textContent = tr("历史", "History", "履歴");
    const control = document.getElementById("mk-android-ctrl-btn");
    if (control) control.setAttribute("aria-label", tr("打开控制栏", "Open navigation", "操作パネルを開く"));
    const newButton = document.getElementById("mk-android-new-btn");
    if (newButton) newButton.textContent = tr("＋ 新对话", "＋ New chat", "＋ 新規チャット");
    if (titleEl) {
      if (activeTab === "chat") {
        const selected = document.querySelector("#session-history .session-row.selected .session-title");
        titleEl.textContent = selected ? selected.textContent : "Mikuchin";
      } else {
        const source = webTabs().find(b => b.dataset.tab === activeTab);
        titleEl.textContent = source ? tabLabel(source) : "Mikuchin";
      }
    }
    document.querySelectorAll(".mk-android-nav-btn").forEach((btn) => {
      if (btn.dataset.targetTab === activeTab) btn.setAttribute("aria-current", "page");
      else btn.removeAttribute("aria-current");
    });
    if (activeTab === "settings") {
      refreshTailscaleSettingsCard();
    }
  }

  let latestAuthUrl = "";

  function renderTailscaleSettingsCard(raw) {
    const stateEl = document.getElementById("mk-ts-state");
    const nodeEl = document.getElementById("mk-ts-node");
    const ipEl = document.getElementById("mk-ts-ip");
    const authBtn = document.getElementById("mk-ts-open-auth");
    if (!stateEl || !nodeEl || !ipEl || !raw) return;

    let st = raw;
    if (typeof raw === "string") {
      try { st = JSON.parse(raw); } catch { return; }
    }
    const state = st.state || "Stopped";
    latestAuthUrl = st.authUrl || "";
    nodeEl.textContent = st.hostname || "mikuchin-android";
    ipEl.textContent = st.tailscaleIp || "—";

    if (state === "Running") {
      stateEl.textContent = "已连接";
    } else if (state === "NeedsLogin" || latestAuthUrl) {
      stateEl.textContent = "等待授权";
    } else if (state === "Starting") {
      stateEl.textContent = "连接中...";
    } else if (state === "Error") {
      stateEl.textContent = "失败" + (st.error ? " (" + st.error + ")" : "");
    } else {
      stateEl.textContent = "未连接";
    }

    if (authBtn) {
      authBtn.style.display = latestAuthUrl && state !== "Running" ? "inline-flex" : "none";
    }
  }

  function refreshTailscaleSettingsCard() {
    if (window.MikuchinAndroid && window.MikuchinAndroid.getTailscaleStatus) {
      renderTailscaleSettingsCard(window.MikuchinAndroid.getTailscaleStatus());
    }
  }

  window.onTailscaleStatus = (statusJson) => {
    renderTailscaleSettingsCard(statusJson);
  };

  function initAndroidShell() {
    document.documentElement.dataset.theme = "light";
    const darkToggle = document.getElementById("dark-toggle");
    if (darkToggle) {
      const toggleRow = darkToggle.closest(".st-toggle-row");
      if (toggleRow) toggleRow.style.display = "none";
    }

    const main = document.querySelector("main");
    const sidebar = document.getElementById("session-sidebar");
    const backdrop = document.getElementById("session-backdrop");
    if (!main || !sidebar || !backdrop) return;

    // 1. Lift #session-backdrop and #session-sidebar to <main> so the drawer works across all views
    if (sidebar.parentElement !== main) {
      main.insertBefore(backdrop, main.firstChild);
      main.insertBefore(sidebar, backdrop.nextSibling);
    }
    sidebar.hidden = false;

    // 2. Create persistent top-left control bar above <main>
    if (!document.getElementById("mk-android-topbar")) {
      const topbar = document.createElement("div");
      topbar.id = "mk-android-topbar";
      topbar.innerHTML =
        '<button type="button" id="mk-android-ctrl-btn" aria-label="打开控制栏" aria-expanded="false">☰ <span data-i18n-ignore>历史</span></button>' +
        '<span id="mk-android-title" data-i18n-ignore>Mikuchin</span>' +
        '<button type="button" id="mk-android-new-btn" data-i18n-ignore>＋ 新对话</button>';
      main.parentNode.insertBefore(topbar, main);

      document.getElementById("mk-android-ctrl-btn").onclick = () => {
        setDrawerOpen(!sidebar.classList.contains("mobile-open"));
      };
      document.getElementById("mk-android-new-btn").onclick = () => {
        if (typeof showTab === "function") showTab("chat");
        document.getElementById("new-btn")?.click();
        setDrawerOpen(false);
      };
    }

    backdrop.onclick = () => setDrawerOpen(false);
    const toggleBtn = document.getElementById("sidebar-toggle");
    if (toggleBtn) toggleBtn.onclick = () => setDrawerOpen(false);

    // 3. Mirror the available server tabs, including capability changes after health polling.
    if (!document.getElementById("mk-android-drawer-nav")) {
      const nav = document.createElement("nav");
      nav.id = "mk-android-drawer-nav";
      sidebar.appendChild(nav);
      const header = document.querySelector(".st-header .st-tabs");
      if (header) {
        new MutationObserver(updateTopBarAndNav).observe(header, {
          attributes: true, attributeFilter: ["hidden", "aria-selected"],
          childList: true, characterData: true, subtree: true
        });
      }
      document.addEventListener("mikuchin-language-changed", updateTopBarAndNav);
    }

    // 4. Clicking any historical chat in #session-history switches back to Chat view and closes drawer
    const histBox = document.getElementById("session-history");
    if (histBox && !histBox.dataset.androidBound) {
      histBox.dataset.androidBound = "1";
      histBox.addEventListener("click", (e) => {
        const titleBtn = e.target.closest(".session-title");
        if (titleBtn) {
          if (typeof showTab === "function") showTab("chat");
          setDrawerOpen(false);
          setTimeout(updateTopBarAndNav, 120);
        }
      });
    }

    const newBtn = document.getElementById("new-btn");
    if (newBtn && !newBtn.dataset.androidBound) {
      newBtn.dataset.androidBound = "1";
      newBtn.addEventListener("click", () => {
        if (typeof showTab === "function") showTab("chat");
        setDrawerOpen(false);
        setTimeout(updateTopBarAndNav, 120);
      });
    }

    // 5. Wrap showTab so topbar & active nav button stay synced
    if (typeof window.showTab === "function" && !window.showTab.__androidWrapped) {
      const origShowTab = window.showTab;
      const wrapped = function (name) {
        const res = origShowTab.apply(this, arguments);
        updateTopBarAndNav();
        return res;
      };
      wrapped.__androidWrapped = true;
      window.showTab = wrapped;
    }

    // 6. Add 接口 & Reconnect / Disconnect controls + Tailscale management card to Settings (#view-settings)
    const apiKeyInput = document.getElementById("api-key");
    if (apiKeyInput && !document.getElementById("mk-android-endpoint")) {
      const card = apiKeyInput.closest(".st-card");
      const keyField = apiKeyInput.closest(".st-field");
      if (card && keyField) {
        const epField = document.createElement("div");
        epField.className = "st-field";
        epField.innerHTML =
          '<label class="st-label" for="mk-android-endpoint" data-i18n-ignore>接口</label>' +
          '<input class="st-input" id="mk-android-endpoint" type="text" inputmode="url" autocapitalize="none" spellcheck="false" autocomplete="off">';
        card.insertBefore(epField, keyField);

        const epInput = document.getElementById("mk-android-endpoint");
        epInput.value = (window.MikuchinAndroid && window.MikuchinAndroid.getSavedEndpoint()) || location.origin;

        const actions = document.createElement("div");
        actions.className = "mk-android-conn-actions";
        actions.innerHTML =
          '<button type="button" class="st-btn st-btn--primary" id="mk-android-reconnect" data-i18n-ignore>保存并重连</button>' +
          '<button type="button" class="st-btn st-btn--secondary" id="mk-android-choose-entry" data-i18n-ignore>切换入口</button>' +
          '<button type="button" class="st-btn st-btn--secondary" id="mk-android-disconnect" data-i18n-ignore>断开连接</button>';
        keyField.insertAdjacentElement("afterend", actions);

        document.getElementById("mk-android-reconnect").onclick = () => {
          const ep = epInput.value.trim();
          const key = apiKeyInput.value.trim();
          if (window.MikuchinAndroid) window.MikuchinAndroid.connectEndpoint(ep, key);
        };
        document.getElementById("mk-android-disconnect").onclick = () => {
          if (window.MikuchinAndroid) window.MikuchinAndroid.disconnect();
        };
        document.getElementById("mk-android-choose-entry").onclick = () => {
          if (window.MikuchinAndroid?.showConnectionChooser) window.MikuchinAndroid.showConnectionChooser();
        };

        // Tailscale management section
        const tsCard = document.createElement("div");
        tsCard.className = "st-card";
        tsCard.id = "mk-android-ts-card";
        tsCard.innerHTML =
          '<div class="st-card__title" data-i18n-ignore>Tailscale 网络</div>' +
          '<div class="mk-ts-kv"><span data-i18n-ignore>节点名</span><span id="mk-ts-node" data-i18n-ignore>mikuchin-android</span></div>' +
          '<div class="mk-ts-kv"><span data-i18n-ignore>Tailscale IP</span><span id="mk-ts-ip" data-i18n-ignore>—</span></div>' +
          '<div class="mk-ts-kv"><span data-i18n-ignore>连接状态</span><span id="mk-ts-state" data-i18n-ignore>未连接</span></div>' +
          '<div class="mk-android-conn-actions">' +
          '<button type="button" class="st-btn st-btn--primary" id="mk-ts-reconnect" data-i18n-ignore>重新连接</button>' +
          '<button type="button" class="st-btn st-btn--secondary" id="mk-ts-open-auth" style="display:none" data-i18n-ignore>打开授权页</button>' +
          '<button type="button" class="st-btn st-btn--secondary" id="mk-ts-logout" data-i18n-ignore>退出登录</button>' +
          '</div>';
        card.insertAdjacentElement("afterend", tsCard);

        document.getElementById("mk-ts-reconnect").onclick = () => {
          if (window.MikuchinAndroid && window.MikuchinAndroid.reconnectTailscale) {
            renderTailscaleSettingsCard(window.MikuchinAndroid.reconnectTailscale());
          }
        };
        document.getElementById("mk-ts-open-auth").onclick = () => {
          if (latestAuthUrl && window.MikuchinAndroid && window.MikuchinAndroid.openAuthUrl) {
            window.MikuchinAndroid.openAuthUrl(latestAuthUrl);
          }
        };
        document.getElementById("mk-ts-logout").onclick = () => {
          if (window.MikuchinAndroid && window.MikuchinAndroid.logoutTailscale) {
            renderTailscaleSettingsCard(window.MikuchinAndroid.logoutTailscale());
          }
        };

        refreshTailscaleSettingsCard();
      }
    }

    const languageControl = document.querySelector(".st-header .mk-language-control");
    const settingsView = document.getElementById("view-settings");
    if (languageControl && settingsView && !document.getElementById("mk-android-language")) {
      const card = document.createElement("div");
      card.className = "st-card";
      card.id = "mk-android-language";
      const parent = settingsView.querySelector(".about") || settingsView;
      card.append(languageControl);
      parent.prepend(card);
    }
    updateTopBarAndNav();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initAndroidShell);
  } else {
    initAndroidShell();
  }
})();
