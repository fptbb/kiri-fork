"use strict";
const tabIndicatorsByDesktop = new Map();
let lastWarpTime = 0;
let lastWarpTarget = null;
function loadConfig() {
    const config = {};
    for (const entry of getConfigDef()) {
        config[entry.name] = sanitizeConfigNumber(entry.type, KWin.readConfig(entry.name, entry.default), entry.default);
    }
    config.shortcutKeys = readShortcutKeys(name => KWin.readConfig(name, ""));
    NiriImport.apply(config);
    return config;
}
// the appearance settings, the overview's look and the wheel and mouse button binds as JSON for the compiled effects
function decorationsConfig(config) {
    const out = {};
    for (const [name, value] of Object.entries(resolveTabIndicator(config))) {
        if (/^(cornerRadius|tiledState|focusRing|border|shadow|insertHint|tabIndicator|fullscreenBackdropColor|backgroundColor|pointerBinds|overview(Zoom|Backdrop|Shadow|Desktop|Window|Minimap))/.test(name)) {
            out[name] = value;
        }
    }
    return out;
}
// What the compiled effects are told goes in one message per channel and event loop turn: the setters below only note
// that a channel changed, World.update() sends every changed channel once when it is done (and a timer does it for a
// setter that no update follows). A channel whose content is the same as the last send is not sent at all.
const dirtyChannels = new Set();
let channelFlushTimer;
function markChannelDirty(send) {
    const wasClean = dirtyChannels.size === 0;
    dirtyChannels.add(send);
    if (typeof qmlBase === "undefined") {
        flushEffectChannels(); // no effects to batch for (the tests look at what would have been sent)
        return;
    }
    if (!wasClean) {
        return;
    }
    if (channelFlushTimer === undefined) {
        channelFlushTimer = new Delayer(0, () => flushEffectChannels());
    }
    channelFlushTimer?.run();
}
function flushEffectChannels() {
    if (dirtyChannels.size === 0) {
        return;
    }
    channelFlushTimer?.stop();
    const sends = Array.from(dirtyChannels);
    dirtyChannels.clear();
    for (const send of sends) {
        send();
    }
}
let lastDecorationsConfigJson = "";
// niri's layout.background-color per output: output name -> colour
let outputBackgrounds = {};
let baseDecorations = {};
function setOutputBackgrounds(colors) {
    if (JSON.stringify(colors) === JSON.stringify(outputBackgrounds)) {
        return;
    }
    outputBackgrounds = colors;
    sendDecorationsConfig();
}
function sendDecorationsConfig() {
    const out = Object.assign({}, baseDecorations);
    if (Object.keys(outputBackgrounds).length > 0) {
        out["outputBackgrounds"] = outputBackgrounds;
    }
    lastDecorationsConfigJson = JSON.stringify(out);
    if (typeof qmlBase !== "undefined") {
        qmlBase.decorationsConfig = lastDecorationsConfigJson;
    }
}
function setRingConfig(config) {
    baseDecorations = decorationsConfig(config);
    sendDecorationsConfig();
    if (typeof qmlBase === "undefined") {
        return;
    }
    // the continuous gestures need a handler each so that KWin hands the swipe to the script; bad lines go to the log
    const gestures = GestureBinds.effective(config);
    for (const error of gestures.errors) {
        log("gestureBinds, skipped:", error);
    }
    qmlBase.gestureConfig = {
        handlers: GestureBinds.handlers(gestures.binds),
    };
    qmlBase.ringConfig = {
        cornerRadius: config.cornerRadius,
        focusRingEnabled: config.focusRingEnabled,
        focusRingWidth: config.focusRingWidth,
        focusRingUseAccent: config.focusRingUseAccent,
        focusRingActiveColor: config.focusRingActiveColor,
        focusRingInactiveColor: config.focusRingInactiveColor,
        borderEnabled: config.borderEnabled,
        borderWidth: config.borderWidth,
        borderUseAccent: config.borderUseAccent,
        borderActiveColor: config.borderActiveColor,
        borderInactiveColor: config.borderInactiveColor,
        tabIndicatorEnabled: config.tabIndicatorEnabled,
        tabIndicatorHideWhenSingleTab: config.tabIndicatorHideWhenSingleTab,
        tabIndicatorCornerRadius: resolveTabIndicator(config).tabIndicatorCornerRadius,
        tabIndicatorActiveColor: config.tabIndicatorActiveColor !== "" ? config.tabIndicatorActiveColor : config.focusRingActiveColor,
        tabIndicatorInactiveColor: config.tabIndicatorInactiveColor !== "" ? config.tabIndicatorInactiveColor : config.focusRingInactiveColor,
    };
}
const windowDecorations = new Map();
const urgentWindows = new Set();
let lastWindowDecorationsJson = "{}";
let lastUrgentWindowsJson = "[]";
// windows that are not tiled (floating, pinned): the effect keeps their shadows above the tiled windows
const floatingWindows = new Set();
function setWindowFloating(id, floating) {
    if (floating === floatingWindows.has(id)) {
        return;
    }
    if (floating) {
        floatingWindows.add(id);
    }
    else {
        floatingWindows.delete(id);
    }
    publishWindowDecorations();
}
function publishWindowDecorations() {
    markChannelDirty(sendWindowDecorations);
}
function sendWindowDecorations() {
    const obj = {};
    windowDecorations.forEach((v, k) => { obj[k] = v; });
    floatingWindows.forEach(id => { obj[id] = Object.assign({}, obj[id], { floating: true }); });
    const json = JSON.stringify(obj);
    if (json !== lastWindowDecorationsJson) {
        lastWindowDecorationsJson = json;
        if (typeof qmlBase !== "undefined") {
            qmlBase.windowDecorations = json;
        }
    }
}
function setWindowDecorations(id, rule) {
    if (rule === null || Object.keys(rule).length === 0) {
        windowDecorations.delete(id);
    }
    else {
        windowDecorations.set(id, rule);
    }
    publishWindowDecorations();
}
function setWindowUrgent(id, urgent) {
    if (urgent === urgentWindows.has(id)) {
        return;
    }
    if (urgent) {
        urgentWindows.add(id);
    }
    else {
        urgentWindows.delete(id);
    }
    markChannelDirty(sendUrgentWindows);
}
function sendUrgentWindows() {
    const json = JSON.stringify(Array.from(urgentWindows));
    if (json !== lastUrgentWindowsJson) {
        lastUrgentWindowsJson = json;
        if (typeof qmlBase !== "undefined") {
            qmlBase.urgentWindows = json;
        }
    }
}
let lastTabIndicatorsJson = "[]";
// the indicators of the desktops that are shown now (one per output), not of the ones hidden behind them
function shownTabIndicators() {
    const shown = [];
    tabIndicatorsByDesktop.forEach((list, owner) => {
        if (owner.isShown()) {
            shown.push(...list);
        }
    });
    return shown;
}
function isOverTabIndicator(x, y) {
    for (const indicator of shownTabIndicators()) {
        if (x >= indicator.x && x < indicator.x + indicator.width && y >= indicator.y && y < indicator.y + indicator.height) {
            return true;
        }
    }
    return false;
}
let lastTabGroupsJson = "[]";
// `tabIndicators` for the script's fallback windows, `tabGroups` as JSON for the compiled effect
function publishTabIndicators(owner, indicators) {
    if (typeof qmlBase === "undefined") {
        return;
    }
    if (indicators.length > 0) {
        tabIndicatorsByDesktop.set(owner, indicators);
    }
    else {
        tabIndicatorsByDesktop.delete(owner);
    }
    markChannelDirty(sendTabIndicators);
}
function sendTabIndicators() {
    if (typeof qmlBase === "undefined") {
        return;
    }
    // the fallback windows of the script show the indicators of every output
    const shown = shownTabIndicators();
    const json = JSON.stringify(shown);
    if (json !== lastTabIndicatorsJson) {
        lastTabIndicatorsJson = json;
        qmlBase.tabIndicators = shown;
    }
    const groups = [];
    tabIndicatorsByDesktop.forEach(list => {
        for (const indicator of list) {
            groups.push({ windows: indicator.windows, active: indicator.active });
        }
    });
    const groupsJson = JSON.stringify(groups);
    if (groupsJson !== lastTabGroupsJson) {
        lastTabGroupsJson = groupsJson;
        qmlBase.tabGroups = groupsJson;
    }
}
// where Kiri wants a window painted during KWin's interactive resize (id -> [x, y])
const visualPositions = new Map();
let lastVisualPositionsJson = "{}";
// where Kiri wants a full-screen X11 window painted while its real geometry is parked at the screen's corner (id -> [x, y])
const parkedPositions = new Map();
let lastParkedPositionsJson = "{}";
// the output whose strip a tiled window belongs to (id -> output name), only sent when there is more than one output:
// the decorations effect clips the window to that output, like niri clips a workspace to its monitor
const windowOutputs = new Map();
let lastWindowOutputsJson = "{}";
function setWindowOutput(id, name) {
    if (name === null ? !windowOutputs.has(id) : windowOutputs.get(id) === name) {
        return;
    }
    if (name === null) {
        windowOutputs.delete(id);
    }
    else {
        windowOutputs.set(id, name);
    }
    markChannelDirty(sendWindowOutputs);
}
function sendWindowOutputs() {
    if (typeof qmlBase === "undefined") {
        return;
    }
    const obj = {};
    windowOutputs.forEach((v, k) => { obj[k] = v; });
    const json = JSON.stringify(obj);
    if (json !== lastWindowOutputsJson) {
        lastWindowOutputsJson = json;
        qmlBase.windowOutputs = json;
    }
}
// how much Kiri dims a window (id -> opacity below 1: the off-screen opacity times an opacity rule), painted by the
// decorations effect after KWin's blur: KWin's own window opacity fades the blur behind the window as well
const windowOpacities = new Map();
let lastWindowOpacitiesJson = "{}";
function opacityByEffect() {
    return typeof qmlBase !== "undefined" && qmlBase.decorationsEffect === true;
}
function setWindowOpacity(id, opacity) {
    if (opacity === null || opacity >= 1 ? !windowOpacities.has(id) : windowOpacities.get(id) === opacity) {
        return;
    }
    if (opacity === null || opacity >= 1) {
        windowOpacities.delete(id);
    }
    else {
        windowOpacities.set(id, opacity);
    }
    markChannelDirty(sendWindowOpacities);
}
function sendWindowOpacities() {
    if (typeof qmlBase === "undefined") {
        return;
    }
    const obj = {};
    windowOpacities.forEach((v, k) => { obj[k] = v; });
    const json = JSON.stringify(obj);
    if (json !== lastWindowOpacitiesJson) {
        lastWindowOpacitiesJson = json;
        qmlBase.windowOpacities = json;
    }
}
function canParkWindows() {
    return typeof qmlBase === "undefined" || qmlBase.decorationsEffect === true;
}
function setParkedPosition(id, position) {
    const old = parkedPositions.get(id);
    if (position === null ? old === undefined : (old !== undefined && old[0] === position[0] && old[1] === position[1])) {
        return;
    }
    if (position === null) {
        parkedPositions.delete(id);
    }
    else {
        parkedPositions.set(id, position);
    }
    markChannelDirty(sendParkedPositions);
}
function sendParkedPositions() {
    if (typeof qmlBase === "undefined") {
        return;
    }
    const obj = {};
    parkedPositions.forEach((v, k) => { obj[k] = v; });
    const json = JSON.stringify(obj);
    if (json !== lastParkedPositionsJson) {
        lastParkedPositionsJson = json;
        qmlBase.parkedPositions = json;
    }
}
function setVisualPosition(id, position) {
    const old = visualPositions.get(id);
    if (position === null ? old === undefined : (old !== undefined && old[0] === position[0] && old[1] === position[1])) {
        return;
    }
    if (position === null) {
        visualPositions.delete(id);
    }
    else {
        visualPositions.set(id, position);
    }
    markChannelDirty(sendVisualPositions);
}
function sendVisualPositions() {
    if (typeof qmlBase === "undefined") {
        return;
    }
    const obj = {};
    visualPositions.forEach((v, k) => { obj[k] = v; });
    const json = JSON.stringify(obj);
    if (json !== lastVisualPositionsJson) {
        lastVisualPositionsJson = json;
        qmlBase.visualPositions = json;
    }
}
let lastInsertHintJson = "null";
function setInsertHint(rect, windowId = "") {
    if (typeof qmlBase === "undefined") {
        return;
    }
    // `windowId` is the window being dragged out of the grid; the effect fades it
    const json = rect === null && windowId === "" ? "null" : JSON.stringify({
        r: rect === null ? [] : [Math.round(rect.x), Math.round(rect.y), Math.round(rect.width), Math.round(rect.height)],
        w: windowId,
    });
    if (json !== lastInsertHintJson) {
        lastInsertHintJson = json;
        qmlBase.insertHint = json;
    }
}
// the compiled effect kiri_overview is driven through main.qml with JSON calls {m, a, n}; answers come back through
// Kiri.overviewPoll()
let overviewCallSeq = 0;
const overviewCalls = [];
let overviewPollingFlag = false;
// the compiled effect kiri_swipe paints a raw swipe itself: the script tells it how the swipe scrolls and settles
let swipeCallSeq = 0;
const swipeCalls = [];
let swipeVisualForTests = true;
function setSwipeVisualForTests(on) {
    swipeVisualForTests = on;
}
function swipeVisualActive() {
    return typeof qmlBase === "undefined" ? swipeVisualForTests : qmlBase.swipeVisual === true;
}
function swipeCall(member, arg) {
    if (typeof qmlBase === "undefined") {
        swipeCalls.push({ member: member, arg: JSON.stringify(arg) });
        if (swipeCalls.length > 200) {
            swipeCalls.shift();
        }
        return;
    }
    qmlBase.swipeCall = JSON.stringify({ m: member, a: JSON.stringify(Object.assign({ m: member }, arg)), n: ++swipeCallSeq });
}
function overviewEffectLoaded() {
    return typeof qmlBase === "undefined" ? true : qmlBase.overviewEffect === true;
}
// true while Plasma's panel or desktop edit mode is on (qml polls plasmashell); the overview must not open then
let plasmaEditModeFlag = false;
// the tests set it; the script reads it from qml
function setPlasmaEditModeForTests(on) {
    plasmaEditModeFlag = on;
}
function plasmaEditMode() {
    return typeof qmlBase === "undefined" ? plasmaEditModeFlag : qmlBase.plasmaEditMode === true;
}
// true while KWin shows the desktop (Peek at Desktop, Meta+D, the screen edge or the panel widget). The scripting API has
// no property for it (windows hidden that way are not `hidden`), so qml asks KWin's D-Bus showingDesktop when needed
// (queryShowingDesktop). Activating a window would end it.
let showingDesktopFlag = false;
// the tests set it; the script reads it from qml
function setShowingDesktopForTests(on) {
    showingDesktopFlag = on;
}
// calls `callback` with the current state, asked from KWin right now
function queryShowingDesktop(callback) {
    if (typeof qmlBase === "undefined" || typeof qmlBase.queryShowingDesktop !== "function") {
        callback(showingDesktopFlag);
        return;
    }
    qmlBase.queryShowingDesktop(callback);
}
// true while the overview is open: the pointer is not warped and does not give the focus away
function overviewActive() {
    return typeof qmlBase === "undefined" ? overviewPollingFlag : qmlBase.overviewPolling === true;
}
let cursorFollowsFocusOn = false;
let warpPending = false;
let warpBoth = false;
let warpRequestedAt = 0;
const warpFrame = { provider: () => undefined };
function setCursorWarpConfig(config) {
    cursorFollowsFocusOn = config.cursorFollowsFocus;
    lastWarpTarget = null;
    if (!cursorFollowsFocusOn) {
        warpPending = false;
    }
}
// niri's maybe_warp_cursor_to_focus, done by flushCursorWarp once the layout has settled; `both` is the centered variant
function requestCursorWarp(both = false) {
    if (cursorFollowsFocusOn) {
        warpPending = true;
        warpRequestedAt = Date.now();
        warpBoth = warpBoth || both;
    }
}
// while an action hands the focus around on its way (a column sent to another output first gives the focus to its
// neighbour), the pending warp waits for the focus that stays
let cursorWarpHolds = 0;
function holdCursorWarp(action) {
    cursorWarpHolds++;
    try {
        return action();
    }
    finally {
        cursorWarpHolds--;
    }
}
function cancelCursorWarp() {
    warpPending = false;
    warpBoth = false;
}
// niri's move_cursor_to_rect: only the coordinate that is outside the window is moved to its middle
function cursorWarpTarget(cursor, rect, both) {
    const xIn = cursor.x >= rect.x && cursor.x <= rect.x + rect.width;
    const yIn = cursor.y >= rect.y && cursor.y <= rect.y + rect.height;
    if (xIn && yIn) {
        return null;
    }
    const centerX = rect.x + rect.width / 2;
    const centerY = rect.y + rect.height / 2;
    if (!both && yIn) {
        return { x: centerX, y: cursor.y };
    }
    if (!both && xIn) {
        return { x: cursor.x, y: centerY };
    }
    return { x: centerX, y: centerY };
}
function warpView(frame, own) {
    const centerX = frame.x + frame.width / 2;
    const centerY = frame.y + frame.height / 2;
    for (const output of Workspace.screens) {
        const area = Workspace.clientArea(7 /* ClientAreaOption.ScreenArea */, output, currentDesktopOn(output));
        if (centerX >= area.x && centerX < area.x + area.width && centerY >= area.y && centerY < area.y + area.height) {
            return area;
        }
    }
    return Workspace.clientArea(7 /* ClientAreaOption.ScreenArea */, own, currentDesktopOn(own));
}
function flushCursorWarp() {
    if (!warpPending || cursorWarpHolds > 0) {
        return;
    }
    const both = warpBoth;
    const active = Workspace.activeWindow;
    if (Date.now() - warpRequestedAt > 1000) {
        warpPending = false;
        warpBoth = false;
        return;
    }
    if (active !== null && active.desktops.length > 0 && !isOnShownDesktop(active)) {
        return;
    }
    // KWin may still name the desktop it is removing as the current one; the warp waits for the one it switches to
    if (Workspace.screens.some(output => !Workspace.desktops.includes(currentDesktopOn(output)))) {
        return;
    }
    // niri does not warp while the overview is up
    if (overviewActive() || active === null || active.desktopWindow || active.dock || active.minimized || Clients.isShellUi(active)) {
        warpPending = false;
        warpBoth = false;
        return;
    }
    // niri warps to the place the window ends up in
    const placed = warpFrame.provider(active);
    if (placed === null) {
        return;
    }
    warpPending = false;
    warpBoth = false;
    const frame = placed ?? active.frameGeometry;
    // the output the window is going to be on: its own may still be the one it left
    const view = warpView(frame, active.output);
    const x1 = Math.max(frame.x, view.x);
    const y1 = Math.max(frame.y, view.y);
    const x2 = Math.min(frame.x + frame.width, view.x + view.width);
    const y2 = Math.min(frame.y + frame.height, view.y + view.height);
    if (x2 <= x1 || y2 <= y1) {
        return;
    }
    const target = cursorWarpTarget(Workspace.cursorPos, { x: x1, y: y1, width: x2 - x1, height: y2 - y1 }, both);
    if (target !== null) {
        warpPointerTo(target.x, target.y);
    }
}
// starts Kiri's settings window; only the compiled effect can start programs, so without it nothing happens
let settingsOpenedForTests = 0;
function openSettingsWindow() {
    if (typeof qmlBase === "undefined") {
        settingsOpenedForTests++;
        return;
    }
    qmlBase.openSettings();
}
let hotkeyOverlayToggledForTests = 0;
function toggleHotkeyOverlay() {
    if (typeof qmlBase === "undefined") {
        hotkeyOverlayToggledForTests++;
        return;
    }
    qmlBase.toggleHotkeyOverlay();
}
function getHotkeyOverlayToggledForTests() {
    return hotkeyOverlayToggledForTests;
}
function getSettingsOpenedForTests() {
    return settingsOpenedForTests;
}
// moves the pointer through the compiled effect; without it the pointer goes to the centre of the focused window
function warpPointerTo(x, y) {
    lastWarpTime = Date.now();
    lastWarpTarget = { x: x, y: y };
    if (typeof qmlBase === "undefined") {
        Workspace.warpPointerTo(x, y);
        return;
    }
    qmlBase.warpPointer(x, y);
}
// true when a pointer move is probably the echo of our own warp, which must not run focus-follows-mouse: niri's warp
// is no pointer motion. The echo is known by where it lands, as the windows there may not have taken their new places
// yet (a window that changes size keeps its old frame until it commits); the active window is looked up where Kiri
// put it for the same reason
function recentlyWarped(pos) {
    const sinceWarp = Date.now() - lastWarpTime;
    const target = lastWarpTarget;
    lastWarpTarget = null; // the first pointer event after the warp is its echo or none comes
    if (target !== null && sinceWarp <= 500 && Math.abs(pos.x - target.x) <= 1 && Math.abs(pos.y - target.y) <= 1) {
        return true;
    }
    const active = Workspace.activeWindow;
    if (sinceWarp > 200 || active === null) {
        return false;
    }
    const g = warpFrame.provider(active) ?? active.frameGeometry;
    return pos.x >= g.x && pos.x < g.x + g.width && pos.y >= g.y && pos.y < g.y + g.height;
}
function overviewCall(member, arg) {
    if (typeof qmlBase === "undefined") {
        overviewCalls.push({ member: member, arg: arg });
        if (overviewCalls.length > 200) {
            overviewCalls.shift();
        }
        return;
    }
    qmlBase.overviewCall = JSON.stringify({ m: member, a: arg, n: ++overviewCallSeq });
}
function overviewWarmPoke() {
    if (typeof qmlBase !== "undefined") {
        qmlBase.overviewWarmPoke = (qmlBase.overviewWarmPoke ?? 0) + 1;
    }
}
function setOverviewPolling(polling) {
    overviewPollingFlag = polling;
    if (typeof qmlBase !== "undefined") {
        qmlBase.overviewPolling = polling;
    }
}
function setDesktopRows(rows) {
    if (typeof qmlBase === "undefined") {
        return;
    }
    qmlBase.setDesktopRows(rows);
}
// calls `callback` with the held pointer buttons (Qt::MouseButtons bits) and the held keyboard modifiers
// (Qt::KeyboardModifiers bits, -1 when unknown), asked from the effect in one call
function queryPointerButtons(callback) {
    if (typeof qmlBase === "undefined") {
        callback(0, -1);
        return;
    }
    qmlBase.queryPointerButtons(callback);
}
// calls `callback` with whether the window is an X11 window, asked from the effect
function queryX11Window(kwinClient, callback) {
    if (typeof qmlBase === "undefined") {
        callback(kwinClient.x11 !== false);
        return;
    }
    if (/X11Window/.test(String(kwinClient))) {
        callback(true);
        return;
    }
    qmlBase.queryX11Window(String(kwinClient.internalId), callback);
}
class Kiri {
    constructor(config, world = new World(config)) {
        this.config = config;
        setRingConfig(config);
        this.configJson = JSON.stringify(config);
        this.world = world;
        this.focusFollowsMouse = config.focusFollowsMouse ? new FocusFollowsMouse(() => this.world.isScrollBusy(), config.focusFollowsMouseMaxScroll, config.focusFollowsMouseModifier, from => this.world.focusOutputAtPointer(from), config.followMinVisiblePercent) : null;
        this.edgeScroll = this.makeEdgeScroll(config);
    }
    makeEdgeScroll(config) {
        return config.edgeScroll ? new EdgeScroll(dx => this.world.edgeScrollStep(dx), () => this.world.isScrollBusy(), config.edgeScrollDelay, config.edgeScrollRepeat, config.edgeScrollInner) : null;
    }
    gestureScroll(amount) {
        this.world.gestureScroll(amount);
    }
    gestureRaw(json) {
        this.world.gestureRaw(json);
    }
    gestureScrollFinish(delayed) {
        this.world.gestureScrollFinish(delayed);
    }
    gestureRawLost() {
        this.world.gestureRawLost();
    }
    overviewWarm() {
        this.world.overviewWarm();
    }
    // the decorations effect was loaded or unloaded: the window opacities move between it and KWin
    decorationsEffectChanged() {
        this.world.reapplyOpacities();
    }
    overviewPoll(json) {
        this.world.overviewPoll(json);
    }
    gestureSwipeDesktop(down, natural) {
        this.world.gestureSwipeDesktop(down, natural);
    }
    // re-reads the settings and rebuilds the World with the same layout if any changed
    reloadConfig() {
        const config = loadConfig();
        const configJson = JSON.stringify(config);
        if (configJson === this.configJson) {
            return false;
        }
        log("settings changed, reloading");
        const layout = this.world.captureLayout();
        let keyBindings = this.world.releaseKeyBindings();
        if (JSON.stringify(config.shortcutKeys) !== JSON.stringify(this.config.shortcutKeys)) {
            keyBindings.destroy();
            keyBindings = null;
            const removed = Object.keys(this.config.shortcutKeys).filter(name => !(name in config.shortcutKeys));
            KeyBindings.resetToDefaultKeys(removed);
        }
        this.world.destroy(true);
        let built = null;
        try {
            built = new World(config, keyBindings, layout);
            this.world = built;
            this.config = config;
            this.configJson = configJson;
            this.focusFollowsMouse?.destroy();
            this.focusFollowsMouse = config.focusFollowsMouse ? new FocusFollowsMouse(() => this.world.isScrollBusy(), config.focusFollowsMouseMaxScroll, config.focusFollowsMouseModifier, from => this.world.focusOutputAtPointer(from), config.followMinVisiblePercent) : null;
            this.edgeScroll?.destroy();
            this.edgeScroll = this.makeEdgeScroll(config);
            setRingConfig(config);
        }
        catch (error) {
            log("failed to apply the new settings, going back to the old ones:", error, error.stack);
            if (built !== null) {
                // it is running (its signals are connected): stop it before the old settings get a new world
                keyBindings = built.releaseKeyBindings();
                built.destroy(true);
            }
            this.world = new World(this.config, keyBindings, layout);
        }
        return true;
    }
    // the hotkey overlay's lists, read from kglobalaccel when it opens
    hotkeyOverlayModel(done) {
        HotkeyOverlay.collect(this.config.hotkeyOverlayHideNotBound, this.config.hotkeyOverlayEntries, done);
    }
    hotkeyOverlaySkipAtStartup() {
        return this.config.hotkeyOverlaySkipAtStartup;
    }
    // the layout and the view as JSON for the next run of the script
    // only the save at exit is stamped: a stamp in the periodic saves would make every one of them differ from the last
    saveState(atExit = false) {
        return JSON.stringify(this.world.captureLayout(atExit ? Date.now() : 0));
    }
    static parseState(json) {
        if (typeof json !== "string" || json === "") {
            return null;
        }
        try {
            const data = JSON.parse(json);
            if (data === null || typeof data !== "object" || !Array.isArray(data.columns)) {
                return null;
            }
            return {
                columns: data.columns,
                floating: Array.isArray(data.floating) ? data.floating : [],
                manual: Array.isArray(data.manual) ? data.manual : [],
                floatingFrames: Array.isArray(data.floatingFrames) ? data.floatingFrames : [],
                views: Array.isArray(data.views) ? data.views : [],
                namedDesktops: Array.isArray(data.namedDesktops) ? data.namedDesktops.filter((id) => typeof id === "string") : [],
                previousDesktop: typeof data.previousDesktop === "string" ? data.previousDesktop : undefined,
                ownFrames: Array.isArray(data.ownFrames) ? data.ownFrames.filter((f) => f !== null && typeof f.id === "string" && Array.isArray(f.own) && Array.isArray(f.tile) && typeof f.at === "number") : [],
                rememberedColumns: Kiri.parseRememberedColumns(data.rememberedColumns),
            };
        }
        catch (error) {
            log("the saved state is not valid:", error);
            return null;
        }
    }
    static parseRememberedColumns(data) {
        const columns = Object.create(null);
        if (data === null || typeof data !== "object" || Array.isArray(data)) {
            return columns;
        }
        for (const [key, value] of Object.entries(data)) {
            if (key === "" || value === null || typeof value !== "object") {
                continue;
            }
            const saved = value;
            if (typeof saved.width !== "number" || !isFinite(saved.width) || saved.width <= 0 ||
                typeof saved.areaWidth !== "number" || !isFinite(saved.areaWidth) || saved.areaWidth <= 0 ||
                typeof saved.gap !== "number" || !isFinite(saved.gap) || saved.gap < 0) {
                continue;
            }
            columns[key] = {
                width: saved.width,
                fixed: saved.fixed === true,
                setByUser: saved.setByUser === true,
                areaWidth: saved.areaWidth,
                gap: saved.gap,
                beforeMaximize: typeof saved.beforeMaximize === "number" && isFinite(saved.beforeMaximize) && saved.beforeMaximize > 0 ? saved.beforeMaximize : undefined,
                presetIndex: typeof saved.presetIndex === "number" && Number.isInteger(saved.presetIndex) && saved.presetIndex >= 0 ? saved.presetIndex : undefined,
            };
        }
        return columns;
    }
    destroy() {
        this.focusFollowsMouse?.destroy();
        this.focusFollowsMouse = null;
        this.edgeScroll?.destroy();
        this.edgeScroll = null;
        this.world.destroy();
    }
}
// for the tests: KWin gives every script run fresh module state, a test run that goes on in the same process does not
function resetModuleStateForTests() {
    for (const map of [windowDecorations, visualPositions, parkedPositions, windowOutputs, windowOpacities, tabIndicatorsByDesktop]) {
        map.clear();
    }
    urgentWindows.clear();
    floatingWindows.clear();
    lastWindowDecorationsJson = "{}";
    lastUrgentWindowsJson = "[]";
    lastVisualPositionsJson = "{}";
    lastParkedPositionsJson = "{}";
    lastWindowOutputsJson = "{}";
    lastWindowOpacitiesJson = "{}";
    dirtyChannels.clear();
    lastTabIndicatorsJson = "[]";
    lastTabGroupsJson = "[]";
    lastInsertHintJson = "null";
    lastWarpTime = 0;
    lastWarpTarget = null;
    warpPending = false;
    warpBoth = false;
    warpRequestedAt = 0;
    cursorWarpHolds = 0;
    showingDesktopFlag = false;
    plasmaEditModeFlag = false;
    kiriSwitchOutput = null;
    kwinSwitch = null;
    desktopCause = null;
    shortcutEvent = null;
    lastDesktopLabels.clear();
    resetActivationGuard();
}
// Columns that are scrolled out of view are parked below the screens but keep their x, and next to another output that x is
// inside the neighbour: KWin then says the window is on the neighbour. Two things follow, and are corrected here.
let fixingActivation = false;
// Kiri switched output O and KWin hands the focus to a parked window of another output's strip: O's own last focused window
// gets it instead, or nothing, with O staying the focused output. True when the activation was handled here.
function refocusOwnWindow(world, kwinClient) {
    const switchedName = kiriSwitchOutput;
    if (switchedName === null || fixingActivation || !world.isPerScreenDesktops()) {
        return false;
    }
    let handled = false;
    world.doIfTiled(kwinClient, (clientManager, desktopManager, window) => {
        const output = Workspace.screens.find(screen => screen.name === switchedName);
        if (output === undefined || window.column.grid.desktop.outputName === switchedName) {
            return;
        }
        handled = true;
        fixingActivation = true;
        try {
            const own = desktopManager.getDesktopInCurrentActivity(currentDesktopOn(output), switchedName)?.grid.getLastFocusedWindow() ?? null;
            if (own !== null) {
                own.focus();
            }
            else {
                Workspace.activeWindow = null;
                desktopManager.setForcedOutput(switchedName);
            }
        }
        finally {
            fixingActivation = false;
        }
    });
    return handled;
}
// KWin switched output B and then activated a window of the strip of output A that it thinks is on B (`switched`) (the task manager,
// Alt+Tab): A shows that desktop, the window scrolls into A, B gets its desktop back, and the window keeps the focus.
function undoWrongSwitch(world, kwinClient, switched) {
    if (switched === null || fixingActivation || !world.isPerScreenDesktops() || kwinClient.desktops.length !== 1 || kwinClient.desktops[0] !== switched.to) {
        return;
    }
    world.doIfTiled(kwinClient, (clientManager, desktopManager, window) => {
        const desktop = kwinClient.desktops[0];
        const stripOutput = desktopManager.getOutputByName(window.column.grid.desktop.outputName);
        if (stripOutput.name === switched.output.name || switched.from === undefined) {
            return;
        }
        fixingActivation = true;
        try {
            gotoDesktop(desktop, "activated-window-own-output", stripOutput);
            gotoDesktop(switched.from, "undo-wrong-output", switched.output);
        }
        finally {
            fixingActivation = false;
        }
    });
    if (Workspace.activeWindow !== kwinClient) {
        activateWindow(kwinClient, "undo-wrong-output");
    }
}
function initWorkspaceSignalHandlers(world, focusPasser) {
    const manager = new SignalManager();
    manager.connect(Workspace.windowAdded, (kwinClient) => {
        if (Clients.isKiriSettings(kwinClient)) {
            world.onSettingsWindowAdded();
        }
        world.do((clientManager, desktopManager) => {
            clientManager.addClient(kwinClient);
        });
        world.overviewWarmSoon();
    });
    manager.connect(Workspace.windowRemoved, (kwinClient) => {
        world.onWindowRemoved(kwinClient);
        world.do((clientManager, desktopManager) => {
            const wasTiled = clientManager.findTiledWindow(kwinClient) !== null;
            clientManager.removeClient(kwinClient, 1 /* FocusPassing.Type.Immediate */, true);
            if (wasTiled && !clientManager.hasClosedSlot()) {
                world.holdArrangeForClose();
                // niri warps to where the window that gets the focus ends up: the layout settles after the hold
                if (focusPasser.isPassing()) {
                    requestCursorWarp();
                }
            }
        });
    });
    manager.connect(Workspace.windowActivated, (kwinClient) => {
        if (kwinClient === null) {
            focusPasser.activate();
        }
        else {
            // taken before Kiri scrolls the window: only while KWin thinks it is on the output it just switched
            const switched = kwinSwitch !== null && kwinClient.output?.name === kwinSwitch.output.name ? kwinSwitch : null;
            kwinSwitch = null;
            if (refocusOwnWindow(world, kwinClient)) {
                return;
            }
            focusPasser.clearIfDifferent(kwinClient);
            world.do((clientManager, desktopManager) => {
                clientManager.onClientFocused(kwinClient);
            });
            undoWrongSwitch(world, kwinClient, switched);
        }
    });
    initDesktopLog();
    manager.connect(Workspace.currentDesktopChanged, (previous, current, output) => {
        if (desktopCause === null && output !== undefined && Workspace.screens.length > 1) {
            kwinSwitch = { output: output, from: previous, to: current };
        }
        logDesktopChange(output);
        focusPasser.clear(); // a focus request from before the switch belongs to the old desktop
        world.onDesktopChanged();
        world.overviewWarmSoon();
        world.do((clientManager) => clientManager.gestureDragFollowDesktop(current, output)); // re-arranges the desktop too
    });
    manager.connect(Workspace.currentActivityChanged, () => {
        world.do(() => { }); // re-arrange desktop
    });
    manager.connect(Workspace.screensChanged, () => {
        world.do((clientManager, desktopManager) => {
            desktopManager.onScreensChanged();
        });
    });
    manager.connect(Workspace.activitiesChanged, () => {
        world.do((clientManager, desktopManager) => {
            desktopManager.updateActivities();
        });
    });
    manager.connect(Workspace.desktopsChanged, () => {
        world.do((clientManager, desktopManager) => {
            desktopManager.updateDesktops();
        });
    });
    manager.connect(Workspace.virtualScreenSizeChanged, () => {
        world.onScreenResized(true);
    });
    return manager;
}
class PresetWidths {
    constructor(presetWidths, spacing) {
        this.presets = PresetWidths.parsePresetWidths(presetWidths, spacing);
    }
    // like niri's toggle_width: after a preset was applied, the next press goes by index, however the client rounded
    // the size; otherwise the first preset that is more than 1 px (fractional scaling allowance) past the current width
    // goes through the presets in the order they were configured, like niri (not sorted)
    cycle(column, forwards) {
        const minWidth = column.getMinWidth();
        const maxWidth = column.getMaxWidth();
        const widths = this.getOrdered(column.grid.desktop.tilingArea.width).map(w => clamp(w, minWidth, maxWidth));
        const len = widths.length;
        if (len === 0) {
            return;
        }
        const current = column.getWidth();
        // the resizers keep an index into the sorted list, so find the preset again by its width
        let index = column.getPresetIndex() === undefined ? undefined : widths.indexOf(column.getNominalWidth());
        if (index !== undefined && index >= 0) {
            index = (index + (forwards ? 1 : len - 1)) % len;
        }
        else if (forwards) {
            index = widths.findIndex(width => current + 1 < width);
            if (index < 0) {
                index = 0;
            }
        }
        else {
            index = len - 1;
            while (index >= 0 && !(widths[index] + 1 < current)) {
                index--;
            }
            if (index < 0) {
                index = len - 1;
            }
        }
        column.setWidth(widths[index], true);
        column.setPresetIndex(index, widths);
    }
    next(currentWidth, minWidth, maxWidth, tilingAreaWidth) {
        const widths = this.getWidths(minWidth, maxWidth, tilingAreaWidth);
        const nextIndex = widths.findIndex(width => width > currentWidth);
        return nextIndex >= 0 ? widths[nextIndex] : widths[0];
    }
    prev(currentWidth, minWidth, maxWidth, tilingAreaWidth) {
        const widths = this.getWidths(minWidth, maxWidth, tilingAreaWidth).reverse();
        const nextIndex = widths.findIndex(width => width < currentWidth);
        return nextIndex >= 0 ? widths[nextIndex] : widths[0];
    }
    // the presets in the order they were configured, not sorted and not clamped (niri cycles through them by index)
    getOrdered(tilingAreaWidth) {
        return this.presets.map(f => f(tilingAreaWidth));
    }
    getWidths(minWidth, maxWidth, tilingAreaWidth) {
        const widths = this.presets.map(f => clamp(f(tilingAreaWidth), minWidth, maxWidth));
        widths.sort((a, b) => a - b);
        return uniq(widths);
    }
    static parsePresetWidths(presetWidths, spacing) {
        return presetWidths.split(",").map(widthStr => PresetWidths.parseWidth(widthStr, spacing));
    }
    // parses a single size like "50%", "800px" or "0.5" into a function of the available space; throws if invalid
    static parseWidth(widthStr, spacing) {
        function getRatioFunction(ratio) {
            return (tilingAreaWidth) => Math.floor((tilingAreaWidth + spacing) * ratio - spacing);
        }
        widthStr = widthStr.trim();
        const widthPx = PresetWidths.parseNumberWithSuffix(widthStr, "px");
        if (widthPx !== undefined) {
            return () => widthPx;
        }
        const widthPct = PresetWidths.parseNumberWithSuffix(widthStr, "%");
        if (widthPct !== undefined) {
            return getRatioFunction(widthPct / 100.0);
        }
        return getRatioFunction(PresetWidths.parseNumberSafe(widthStr));
    }
    static parseNumberSafe(str) {
        const num = Number(str);
        if (!isFinite(num) || num <= 0) {
            throw new Error("Invalid number: " + str);
        }
        return num;
    }
    static parseNumberWithSuffix(str, suffix) {
        if (!str.endsWith(suffix)) {
            return undefined;
        }
        return PresetWidths.parseNumberSafe(str.substring(0, str.length - suffix.length).trim());
    }
}
// niri's SizeChange (set-column-width, set-window-width, set-window-height): "50%" and "800" set a size,
// "+10%" and "-100" change it. Percentages are shares of the working area, pixels are logical pixels.
class SizeChange {
    constructor(percent, relative, value) {
        this.percent = percent;
        this.relative = relative;
        this.value = value;
    }
    // `px` suffixes ("800px") are accepted too; undefined if the text is not a size change
    static parse(text) {
        let str = text.trim();
        const percent = str.endsWith("%");
        if (percent) {
            str = str.substring(0, str.length - 1);
        }
        else if (str.endsWith("px")) {
            str = str.substring(0, str.length - 2);
        }
        str = str.trim();
        if (!/^[+-]?\d+(\.\d+)?$/.test(str) || (!percent && str.includes("."))) {
            return undefined;
        }
        return new SizeChange(percent, str.startsWith("+") || str.startsWith("-"), parseFloat(str));
    }
    // a comma-separated list; an entry that does not parse stays in its place as undefined, so the numbering of the
    // slots holds
    static parseList(text) {
        return text.trim() === "" ? [] : text.split(",").map(entry => SizeChange.parse(entry));
    }
    // the size after the change, where `current` is the size now and `full` the size of 100 % (the area plus one gap,
    // so that proportions leave the gaps out like niri's); `gap` is taken off a proportion that is set
    resolve(current, full, gap) {
        if (this.percent) {
            return this.relative ? current + Math.round(full * this.value / 100) : Math.floor(full * this.value / 100 - gap);
        }
        return this.relative ? current + this.value : this.value;
    }
}
class ContextualResizer {
    constructor(presetWidths) {
        this.presetWidths = presetWidths;
    }
    increaseWidth(column) {
        const grid = column.grid;
        const desktop = grid.desktop;
        const visibleRange = desktop.getCurrentVisibleRange();
        const minWidth = column.getMinWidth();
        const maxWidth = column.getMaxWidth();
        if (!Range.contains(visibleRange, column) || column.getWidth() >= maxWidth) {
            return;
        }
        const leftVisibleColumn = grid.getLeftmostVisibleColumn(visibleRange);
        const rightVisibleColumn = grid.getRightmostVisibleColumn(visibleRange);
        if (leftVisibleColumn === null || rightVisibleColumn === null) {
            console.assert(false); // should at least see self
            return;
        }
        const leftSpace = leftVisibleColumn.getLeft() - visibleRange.getLeft();
        const rightSpace = visibleRange.getRight() - rightVisibleColumn.getRight();
        const presets = this.presetWidths.getWidths(minWidth, maxWidth, desktop.tilingArea.width);
        const nominalWidth = column.getNominalWidth();
        const newWidth = findMinPositive([
            column.getWidth() + leftSpace + rightSpace,
            column.getWidth() + leftSpace + rightSpace + leftVisibleColumn.getWidth() + grid.config.gapsInnerHorizontal,
            column.getWidth() + leftSpace + rightSpace + rightVisibleColumn.getWidth() + grid.config.gapsInnerHorizontal,
            ...presets,
        ], 
        // presets are compared with the width that was asked for and with niri's 1 px allowance, the client may have
        // rounded it down
        width => presets.includes(width) ? width - nominalWidth - 1 : width - column.getWidth());
        if (newWidth === undefined) {
            return;
        }
        column.setWidth(newWidth, true);
        column.setPresetIndex(presets.indexOf(newWidth), presets);
        desktop.scrollCenterVisible(column);
    }
    decreaseWidth(column) {
        const grid = column.grid;
        const desktop = grid.desktop;
        const visibleRange = desktop.getCurrentVisibleRange();
        const minWidth = column.getMinWidth();
        const maxWidth = column.getMaxWidth();
        if (!Range.contains(visibleRange, column) || column.getWidth() <= minWidth) {
            return;
        }
        const leftVisibleColumn = grid.getLeftmostVisibleColumn(visibleRange);
        const rightVisibleColumn = grid.getRightmostVisibleColumn(visibleRange);
        if (leftVisibleColumn === null || rightVisibleColumn === null) {
            console.assert(false); // should at least see self
            return;
        }
        let leftOffScreenColumn = grid.getLeftColumn(leftVisibleColumn);
        if (leftOffScreenColumn === column) {
            leftOffScreenColumn = null;
        }
        let rightOffScreenColumn = grid.getRightColumn(rightVisibleColumn);
        if (rightOffScreenColumn === column) {
            rightOffScreenColumn = null;
        }
        const visibleColumnsWidth = rightVisibleColumn.getRight() - leftVisibleColumn.getLeft();
        const unusedWidth = visibleRange.getWidth() - visibleColumnsWidth;
        const leftOffScreen = leftOffScreenColumn === null ? 0 : leftOffScreenColumn.getWidth() + grid.config.gapsInnerHorizontal - unusedWidth;
        const rightOffScreen = rightOffScreenColumn === null ? 0 : rightOffScreenColumn.getWidth() + grid.config.gapsInnerHorizontal - unusedWidth;
        const presets = this.presetWidths.getWidths(minWidth, maxWidth, desktop.tilingArea.width);
        const nominalWidth = column.getNominalWidth();
        const newWidth = findMinPositive([
            column.getWidth() - leftOffScreen,
            column.getWidth() - rightOffScreen,
            ...presets,
        ], width => presets.includes(width) ? nominalWidth - width - 1 : column.getWidth() - width);
        if (newWidth === undefined) {
            return;
        }
        column.setWidth(newWidth, true);
        column.setPresetIndex(presets.indexOf(newWidth), presets);
        desktop.scrollCenterVisible(column);
    }
    maximizeWidth(column) {
        const grid = column.grid;
        const desktop = grid.desktop;
        const presetWidths = this.presetWidths.getWidths(column.getMinWidth(), column.getMaxWidth(), desktop.tilingArea.width);
        if (presetWidths.length === 0) {
            return;
        }
        const maxWidth = presetWidths[presetWidths.length - 1];
        column.setWidth(maxWidth, true);
        desktop.scrollCenterVisible(column);
    }
    minimizeWidth(column) {
        const grid = column.grid;
        const desktop = grid.desktop;
        const presetWidths = this.presetWidths.getWidths(column.getMinWidth(), column.getMaxWidth(), desktop.tilingArea.width);
        if (presetWidths.length === 0) {
            return;
        }
        const minWidth = presetWidths[0];
        column.setWidth(minWidth, true);
        desktop.scrollCenterVisible(column);
    }
}
class RawResizer {
    constructor(presetWidths) {
        this.presetWidths = presetWidths;
    }
    increaseWidth(column) {
        const widths = this.presetWidths.getWidths(column.getMinWidth(), column.getMaxWidth(), column.grid.desktop.tilingArea.width);
        const current = column.getNominalWidth();
        const newWidth = findMinPositive(widths, width => width - current - 1); // 1 px allowance, like niri
        if (newWidth === undefined) {
            return;
        }
        column.setWidth(newWidth, true);
        column.setPresetIndex(widths.indexOf(newWidth), widths);
    }
    decreaseWidth(column) {
        const widths = this.presetWidths.getWidths(column.getMinWidth(), column.getMaxWidth(), column.grid.desktop.tilingArea.width);
        const current = column.getNominalWidth();
        const newWidth = findMinPositive(widths, width => current - width - 1);
        if (newWidth === undefined) {
            return;
        }
        column.setWidth(newWidth, true);
        column.setPresetIndex(widths.indexOf(newWidth), widths);
    }
    maximizeWidth(column) {
        const presetWidths = this.presetWidths.getWidths(column.getMinWidth(), column.getMaxWidth(), column.grid.desktop.tilingArea.width);
        if (presetWidths.length === 0) {
            return;
        }
        const maxWidth = presetWidths[presetWidths.length - 1];
        column.setWidth(maxWidth, true);
    }
    minimizeWidth(column) {
        const presetWidths = this.presetWidths.getWidths(column.getMinWidth(), column.getMaxWidth(), column.grid.desktop.tilingArea.width);
        if (presetWidths.length === 0) {
            return;
        }
        const minWidth = presetWidths[0];
        column.setWidth(minWidth, true);
    }
}
class CenterClamper {
    clampScrollX(desktop, x) {
        const firstColumn = desktop.grid.getFirstScrollingColumn();
        if (firstColumn === null) {
            return 0;
        }
        const lastColumn = desktop.grid.getLastScrollingColumn();
        const minScroll = Math.round(firstColumn.getLeft() - (desktop.tilingArea.width - firstColumn.getWidth()) / 2);
        const maxScroll = Math.round(lastColumn.getLeft() - (desktop.tilingArea.width - lastColumn.getWidth()) / 2);
        return clamp(x, minScroll, maxScroll);
    }
}
class EdgeClamper {
    // when the whole grid fits on the screen it is centered (Karousel's behavior), or aligned to the left like niri does
    constructor(centerWhenFits = true) {
        this.centerWhenFits = centerWhenFits;
    }
    clampScrollX(desktop, x) {
        const minScroll = 0;
        const maxScroll = desktop.grid.getWidth() - desktop.tilingArea.width;
        if (maxScroll < 0) {
            return this.centerWhenFits ? Math.round(maxScroll / 2) : 0;
        }
        return clamp(x, minScroll, maxScroll);
    }
}
// niri's center-focused-column "always": every newly focused column is centered, also when it is already visible
class CenteredScroller {
    constructor() {
        this.alwaysScroll = true;
    }
    scrollToColumn(desktop, column, previous) {
        desktop.scrollCenterColumn(column);
    }
}
class GroupedScroller {
    scrollToColumn(desktop, column) {
        desktop.scrollCenterVisible(column);
    }
}
class LazyScroller {
    scrollToColumn(desktop, column) {
        desktop.scrollIntoView(column);
    }
}
// niri's center-focused-column "on-overflow": a newly focused column is centered only if it doesn't fit
// on the screen together with its neighbour on the side the focus came from
class OnOverflowScroller {
    constructor() {
        this.alwaysScroll = true;
    }
    scrollToColumn(desktop, column, previous) {
        const grid = desktop.grid;
        if (previous === null || previous === column) {
            desktop.scrollIntoView(column);
            return;
        }
        const columns = grid.getColumns();
        const index = columns.indexOf(column);
        const previousIndex = columns.indexOf(previous);
        if (index < 0 || previousIndex < 0) {
            desktop.scrollIntoView(column);
            return;
        }
        const source = columns[previousIndex > index ? Math.min(index + 1, columns.length - 1) : Math.max(index - 1, 0)];
        const left = Math.min(column.getLeft(), source.getLeft());
        const right = Math.max(column.getRight(), source.getRight());
        if (right - left <= desktop.getWorkingWidth() - 2 * grid.config.gapsInnerHorizontal) {
            desktop.scrollIntoView(column);
        }
        else {
            desktop.scrollCenterColumn(column);
        }
    }
}
// the tab bar styles are the tab indicator on top of the column (or on its left), inside it, as long as it and as thick as
// the bar, rounded like the windows unless it has a radius of its own; the attached bar (browser tabs) also sits right on
// the window, with no gaps.
// The layout and the effects get these values
function resolveTabIndicator(config) {
    const attached = config.tabIndicatorStyle === "attached";
    if (config.tabIndicatorStyle !== "tabs" && !attached) {
        return config;
    }
    return Object.assign({}, config, {
        tabIndicatorPosition: config.tabIndicatorBarPosition === "left" ? "left" : "top",
        tabIndicatorLength: 1,
        tabIndicatorPlaceWithinColumn: true,
        tabIndicatorWidth: config.tabIndicatorBarHeight,
        tabIndicatorCornerRadius: config.tabIndicatorCornerRadius > 0 ? config.tabIndicatorCornerRadius : config.cornerRadius,
    }, attached ? { tabIndicatorGap: 0, tabIndicatorGapsBetweenTabs: 0 } : {});
}
// niri's touchpad gestures, in the format of GestureBinds.ts
const defaultGestureBinds = [
    "3+SwipeHorizontal=view-scroll",
    "3+SwipeVertical=desktop-switch",
    "4+SwipeVertical=overview",
].join("\n");
const defaultWindowRules = `[
    {
        "class": "(org\\\\.kde\\\\.)?plasmashell",
        "tile": false
    },
    {
        "class": "(org\\\\.kde\\\\.)?polkit-kde-authentication-agent-1",
        "tile": false
    },
    {
        "class": "(org\\\\.kde\\\\.)?kded6",
        "tile": false
    },
    {
        "class": "(org\\\\.kde\\\\.)?kcalc",
        "tile": false
    },
    {
        "class": "(org\\\\.kde\\\\.)?kfind",
        "tile": true
    },
    {
        "class": "(org\\\\.kde\\\\.)?kruler",
        "tile": false
    },
    {
        "class": "(org\\\\.kde\\\\.)?krunner",
        "tile": false
    },
    {
        "class": "(org\\\\.kde\\\\.)?yakuake",
        "tile": false
    },
    {
        "class": "(org\\\\.kde\\\\.)?spectacle",
        "tile": false
    },
    {
        "class": "wl-copy|wl-paste",
        "caption": "wl-clipboard",
        "tile": false
    },
    {
        "class": "steam",
        "caption": "Steam Big Picture Mode",
        "tile": false
    },
    {
        "class": "zoom",
        "caption": "Zoom Cloud Meetings|zoom|zoom <2>",
        "tile": false
    },
    {
        "class": "(org\\\\.mozilla\\\\.)?(firefox|firefox-esr|librewolf|zen|floorp|waterfox)",
        "caption": "Picture-in-Picture",
        "tile": false
    },
    {
        "class": "(org\\\\.chromium\\\\.Chromium|com\\\\.google\\\\.Chrome|com\\\\.brave\\\\.Browser|chromium|chromium-browser|[Gg]oogle-chrome|brave-browser|vivaldi-stable|microsoft-edge|opera)",
        "caption": "Picture in picture",
        "tile": false
    },
    {
        "class": "jetbrains-.*",
        "caption": "splash",
        "tile": false
    },
    {
        "class": "jetbrains-.*",
        "caption": "Unstash Changes|Paths Affected by stash@.*",
        "tile": true
    }
]`;
// Where a key goes in the settings page is decided by tools/gen_config_ui.py (see the comment at its top). A new key
// needs nothing here, but may say  section: "Appearance/Shadow"  (tab/group) to choose its place; a "// comment" after its
// name becomes its tooltip.
const configDef = [
    {
        name: "gapsOuterTop",
        type: "UInt",
        default: 16,
    },
    {
        name: "gapsOuterBottom",
        type: "UInt",
        default: 16,
    },
    {
        name: "gapsOuterLeft",
        type: "UInt",
        default: 16,
    },
    {
        name: "gapsOuterRight",
        type: "UInt",
        default: 16,
    },
    {
        name: "gapsInnerHorizontal",
        type: "UInt",
        default: 16,
    },
    {
        name: "gapsInnerVertical",
        type: "UInt",
        default: 16,
    },
    {
        name: "manualScrollStep",
        type: "UInt",
        default: 200,
    },
    {
        name: "presetWidths",
        type: "String",
        default: "33.333%, 50%, 66.667%",
    },
    {
        name: "columnWidthStep",
        type: "UInt",
        default: 10,
    },
    {
        name: "windowHeightStep",
        type: "UInt",
        default: 10,
    },
    {
        name: "verticalResizeStep",
        type: "UInt",
        default: 32,
    },
    {
        name: "offScreenOpacity",
        type: "UInt",
        default: 100,
    },
    {
        name: "untileOnDrag",
        type: "Bool",
        default: true,
    },
    {
        name: "dropToTile",
        type: "Bool",
        default: true,
    },
    {
        name: "focusFollowsMouse", // needs KWin's focus policy on "Click to focus" (install.sh sets it)
        type: "Bool",
        default: false, // off like niri
    },
    {
        name: "focusFollowsMouseModifier", // "off": always; else focus only follows the mouse while this key is held
        type: "Enum",
        default: "off",
        choices: ["off", "Meta", "Alt", "Ctrl", "Shift"],
    },
    {
        name: "focusFollowsMouseMaxScroll", // niri's max-scroll-amount, percent of the screen width; 100 = no limit
        type: "UInt",
        default: 100,
    },
    {
        name: "followMinVisiblePercent", // not in niri: pointer focus leaves the view alone when this much of the window is visible; 0 = always scroll
        type: "UInt",
        default: 0,
    },
    {
        name: "edgeScroll", // not in niri: the pointer pushed against the left or right screen edge focuses the neighbouring column
        type: "Bool",
        default: false,
    },
    {
        name: "edgeScrollInner", // also at an edge another output continues past (the pointer steps on the screen it is on)
        type: "Bool",
        default: false,
    },
    {
        name: "edgeScrollDelay", // ms the pointer rests at the edge before the first step
        type: "UInt",
        default: 250,
    },
    {
        name: "edgeScrollRepeat", // ms between the further steps while it stays there
        type: "UInt",
        default: 450,
    },
    {
        name: "cursorFollowsFocus",
        type: "Bool",
        default: false,
    },
    {
        name: "hotCorner",
        type: "Bool",
        default: true,
    },
    {
        name: "hotCornerTopLeft",
        type: "Bool",
        default: true,
    },
    {
        name: "hotCornerTopRight",
        type: "Bool",
        default: false,
    },
    {
        name: "hotCornerBottomLeft",
        type: "Bool",
        default: false,
    },
    {
        name: "hotCornerBottomRight",
        type: "Bool",
        default: false,
    },
    {
        name: "overviewZoom",
        type: "Double",
        default: 0.5,
    },
    {
        name: "overviewBackdropColor",
        type: "String",
        default: "#262626",
    },
    {
        name: "overviewBackdropBlur",
        type: "Bool",
        default: false,
    },
    {
        name: "overviewBackdropBlurRadius",
        type: "UInt",
        default: 48,
    },
    {
        name: "overviewDesktopCornerRadius",
        type: "UInt",
        default: 0,
    },
    {
        name: "overviewWindowIcons",
        type: "Bool",
        default: false,
    },
    {
        name: "overviewWindowTitles",
        type: "Enum",
        default: "off",
        choices: ["off", "hover", "always"],
    },
    {
        name: "overviewMinimap",
        type: "Bool",
        default: false,
    },
    {
        name: "overviewShadowEnabled",
        type: "Bool",
        default: true,
    },
    {
        name: "overviewShadowOffsetX",
        type: "Double",
        default: 0,
    },
    {
        name: "overviewShadowOffsetY",
        type: "Double",
        default: 10,
    },
    {
        name: "overviewShadowSoftness",
        type: "Double",
        default: 40,
    },
    {
        name: "overviewShadowSpread",
        type: "Double",
        default: 10,
    },
    {
        name: "overviewShadowColor",
        type: "String",
        default: "#00000050",
    },
    {
        name: "dndEdgeViewScrollTriggerWidth",
        type: "Double",
        default: 30,
    },
    {
        name: "dndEdgeViewScrollDelay",
        type: "UInt",
        default: 100,
    },
    {
        name: "dndEdgeViewScrollMaxSpeed",
        type: "Double",
        default: 1500,
    },
    {
        name: "dndEdgeWorkspaceSwitchTriggerHeight",
        type: "Double",
        default: 50,
    },
    {
        name: "dndEdgeWorkspaceSwitchDelay",
        type: "UInt",
        default: 100,
    },
    {
        name: "dndEdgeWorkspaceSwitchMaxSpeed",
        type: "Double",
        default: 1500,
    },
    {
        name: "tabbedColumnsByDefault",
        type: "Bool",
        default: false,
    },
    {
        name: "tabIndicatorEnabled",
        type: "Bool",
        default: true,
    },
    {
        // the compiled effect reads it (kwinrc [Script-kiri]): the mouse wheel over a tab indicator switches tabs
        name: "tabIndicatorWheelSwitches",
        type: "Bool",
        default: false,
    },
    {
        // "tabs": a tab bar with the icon and title of every window on top of the column, instead of the thin strip;
        // "attached": the same bar as part of the window's frame, like a browser's tabs
        name: "tabIndicatorStyle",
        type: "Enum",
        default: "indicator",
        choices: ["indicator", "tabs", "attached"],
    },
    {
        name: "tabIndicatorBarHeight",
        type: "UInt",
        default: 28,
    },
    {
        // the tab bar's side of the column; on the left the titles read upwards
        name: "tabIndicatorBarPosition",
        type: "Enum",
        default: "top",
        choices: ["top", "left"],
    },
    {
        // the colour scheme group the attached bar and the titles take: Window, or Header (KDE apps' toolbars)
        name: "tabIndicatorBarColors",
        type: "Enum",
        default: "window",
        choices: ["window", "header"],
    },
    {
        name: "tabIndicatorWidth",
        type: "UInt",
        default: 4,
    },
    {
        name: "tabIndicatorGap",
        type: "Int",
        default: 5,
    },
    {
        name: "tabIndicatorLength",
        type: "Double",
        default: 0.5,
    },
    {
        name: "tabIndicatorPosition",
        type: "Enum",
        default: "left",
        choices: ["left", "right", "top", "bottom"],
    },
    {
        name: "tabIndicatorHideWhenSingleTab",
        type: "Bool",
        default: false,
    },
    {
        name: "tabIndicatorPlaceWithinColumn",
        type: "Bool",
        default: false,
    },
    {
        name: "tabIndicatorGapsBetweenTabs",
        type: "UInt",
        default: 0,
    },
    {
        name: "tabIndicatorCornerRadius",
        type: "UInt",
        default: 0,
    },
    {
        name: "tabIndicatorActiveColor",
        type: "String",
        default: "",
    },
    {
        name: "tabIndicatorInactiveColor",
        type: "String",
        default: "",
    },
    {
        // the tab bar's titles; empty: Plasma's text colours
        name: "tabIndicatorTitleActiveColor",
        type: "String",
        default: "",
    },
    {
        name: "tabIndicatorTitleInactiveColor",
        type: "String",
        default: "",
    },
    {
        name: "tabIndicatorUrgentColor",
        type: "String",
        default: "",
    },
    {
        name: "tabIndicatorActiveGradient",
        type: "String",
        default: "",
    },
    {
        name: "tabIndicatorInactiveGradient",
        type: "String",
        default: "",
    },
    {
        name: "tabIndicatorUrgentGradient",
        type: "String",
        default: "",
    },
    {
        name: "resizeNeighborColumn",
        type: "Bool",
        default: false,
    },
    {
        name: "reMaximize",
        type: "Bool",
        default: false,
    },
    {
        name: "tileMaximized",
        type: "Bool",
        default: true,
    },
    {
        name: "tileFullScreen",
        type: "Bool",
        default: true,
    },
    {
        name: "hideTitlebars",
        type: "Bool",
        default: true,
    },
    {
        name: "tiledState",
        type: "Bool",
        default: true,
    },
    {
        name: "skipSwitcher",
        type: "Bool",
        default: false,
    },
    {
        name: "scrollingLazy",
        type: "Bool",
        default: true,
    },
    {
        name: "scrollingCentered",
        type: "Bool",
        default: false,
    },
    {
        name: "scrollingGrouped",
        type: "Bool",
        default: false,
    },
    {
        name: "scrollingOnOverflow",
        type: "Bool",
        default: false,
    },
    {
        name: "centerGridWhenFits",
        type: "Bool",
        default: false,
    },
    {
        name: "alwaysCenterSingleColumn",
        type: "Bool",
        default: false,
    },
    {
        name: "maximizeSingleColumn", // a lone column fills the tiling area, unless its width was set by hand
        type: "Bool",
        default: false,
    },
    {
        name: "defaultColumnWidth",
        type: "String",
        default: "50%",
    },
    {
        name: "presetHeights",
        type: "String",
        default: "33.333%, 50%, 66.667%",
    },
    {
        name: "columnWidthSet",
        type: "String",
        default: "",
    },
    {
        name: "windowHeightSet",
        type: "String",
        default: "",
    },
    {
        // the compiled effect reads it (kwinrc [Script-kiri]): niri's Mod+middle-button drag that scrolls the view; off
        // gives Mod+middle click back to Plasma's window actions
        name: "middleDragScroll",
        type: "Bool",
        default: true,
    },
    {
        // the compiled effect reads it (kwinrc [Script-kiri]): the gestureBinds with three or more fingers also work on a
        // touchscreen. Off by default: niri has no such swipes, and a touch that lands with three fingers is the app's
        name: "touchscreenGestures",
        type: "Bool",
        default: false,
    },
    {
        // the wheel and mouse button binds of the compiled effect, one per line (";" works too, older configs have it):
        // "Meta+WheelScrollDown=desktop-next@150", each "<modifiers>+<trigger>=<Kiri action>[@<cooldown ms>]" like
        // niri's binds (the default is niri's default wheel binds); a mouse button among the modifiers of a wheel trigger,
        // "MouseBack+WheelScrollDown=focus-right", is held as the modifier (the effect's PointerChordFilter)
        name: "pointerBinds",
        type: "String",
        default: [
            "Meta+WheelScrollDown=desktop-next@150",
            "Meta+WheelScrollUp=desktop-previous@150",
            "Meta+Ctrl+WheelScrollDown=column-move-to-next-desktop@150",
            "Meta+Ctrl+WheelScrollUp=column-move-to-previous-desktop@150",
            "Meta+WheelScrollRight=focus-right",
            "Meta+WheelScrollLeft=focus-left",
            "Meta+Ctrl+WheelScrollRight=column-move-right",
            "Meta+Ctrl+WheelScrollLeft=column-move-left",
            "Meta+Shift+WheelScrollDown=focus-right",
            "Meta+Shift+WheelScrollUp=focus-left",
            "Meta+Ctrl+Shift+WheelScrollDown=column-move-right",
            "Meta+Ctrl+Shift+WheelScrollUp=column-move-left",
        ].join("\n"),
    },
    {
        // touchpad gesture binds, one per line: "<modifiers>+<fingers>+<trigger>=<action>[@<step>]", see GestureBinds.ts.
        // The default is niri's own gestures. gestureScroll, gestureDesktopSwitch and gestureOverview off drop the
        // matching default line
        name: "gestureBinds",
        type: "String",
        default: defaultGestureBinds,
    },
    {
        // a discrete gesture action fires after this much finger travel (libinput units)
        name: "gestureDiscreteThreshold",
        type: "UInt",
        default: 100,
    },
    {
        name: "gestureScroll",
        type: "Bool",
        default: true,
    },
    {
        name: "gestureScrollInvert",
        type: "Bool",
        default: false,
    },
    {
        name: "gestureScrollStep",
        type: "UInt",
        default: 1920,
    },
    {
        name: "gestureSettleDuration",
        type: "UInt",
        default: 250,
    },
    {
        name: "gestureDesktopSwitch",
        type: "Bool",
        default: true,
    },
    {
        name: "gestureOverview",
        type: "Bool",
        default: true,
    },
    {
        name: "closeRelayoutDelay",
        type: "UInt",
        default: 0,
    },
    // niri's `animations` block. Every animation is one text: "off", "spring <damping-ratio> <stiffness> <epsilon>",
    // "<linear|ease-out-quad|ease-out-cubic|ease-out-expo> <duration-ms>" or "cubic-bezier <duration-ms> <x1> <y1> <x2>
    // <y2>".
    // The compiled effects read them from kwinrc ([Script-kiri]); defaults are niri's.
    {
        name: "animationsOff",
        type: "Bool",
        default: false,
    },
    {
        name: "animationsSlowdown",
        type: "Double",
        default: 1.0,
    },
    {
        name: "animWindowOpen",
        type: "String",
        default: "ease-out-expo 150",
    },
    {
        name: "animWindowClose",
        type: "String",
        default: "ease-out-quad 150",
    },
    {
        name: "animWindowMovement",
        type: "String",
        default: "spring 1 800 0.0001",
    },
    {
        name: "animWindowResize",
        type: "String",
        default: "spring 1 800 0.0001",
    },
    {
        name: "animHorizontalViewMovement",
        type: "String",
        default: "spring 1 800 0.0001",
    },
    {
        name: "animWorkspaceSwitch",
        type: "String",
        default: "spring 1 1000 0.0001",
    },
    {
        name: "desktopSwitchSlideWallpaper",
        type: "Bool",
        default: true,
    },
    {
        name: "animOverviewOpenClose",
        type: "String",
        default: "spring 1 800 0.0001",
    },
    {
        name: "tiledKeepBelow",
        type: "Bool",
        default: true,
    },
    {
        name: "floatingKeepAbove",
        type: "Bool",
        default: false,
    },
    {
        name: "noLayering",
        type: "Bool",
        default: false,
    },
    {
        name: "rememberColumnWidth",
        type: "Bool",
        default: false,
    },
    {
        name: "cornerRadius",
        type: "UInt",
        default: 0,
    },
    {
        name: "focusRingEnabled",
        type: "Bool",
        default: true,
    },
    {
        name: "focusRingWidth",
        type: "UInt",
        default: 4,
    },
    {
        name: "focusRingUseAccent",
        type: "Bool",
        default: false,
    },
    {
        name: "focusRingActiveColor",
        type: "String",
        default: "#7fc8ff",
    },
    {
        name: "focusRingInactiveColor",
        type: "String",
        default: "#505050",
    },
    {
        name: "focusRingUrgentColor",
        type: "String",
        default: "#9b0000",
    },
    {
        name: "focusRingActiveGradient",
        type: "String",
        default: "",
    },
    {
        name: "focusRingInactiveGradient",
        type: "String",
        default: "",
    },
    {
        name: "focusRingUrgentGradient",
        type: "String",
        default: "",
    },
    {
        name: "borderEnabled",
        type: "Bool",
        default: false,
    },
    {
        name: "borderWidth",
        type: "UInt",
        default: 4,
    },
    {
        name: "borderUseAccent",
        type: "Bool",
        default: false,
    },
    {
        name: "borderActiveColor",
        type: "String",
        default: "#ffc87f",
    },
    {
        name: "borderInactiveColor",
        type: "String",
        default: "#505050",
    },
    {
        name: "borderUrgentColor",
        type: "String",
        default: "#9b0000",
    },
    {
        name: "borderActiveGradient",
        type: "String",
        default: "",
    },
    {
        name: "borderInactiveGradient",
        type: "String",
        default: "",
    },
    {
        name: "borderUrgentGradient",
        type: "String",
        default: "",
    },
    {
        name: "shadowEnabled",
        type: "Bool",
        default: false,
    },
    {
        name: "shadowOffsetX",
        type: "Int",
        default: 0,
    },
    {
        name: "shadowOffsetY",
        type: "Int",
        default: 5,
    },
    {
        name: "shadowSoftness",
        type: "UInt",
        default: 30,
    },
    {
        name: "shadowSpread",
        type: "Int",
        default: 5,
    },
    {
        name: "shadowDrawBehindWindow",
        type: "Bool",
        default: false,
    },
    {
        name: "shadowUnderTiled",
        type: "Bool",
        default: false,
    },
    {
        name: "shadowColor",
        type: "String",
        default: "#00000077",
    },
    {
        name: "shadowInactiveColor",
        type: "String",
        default: "",
    },
    {
        name: "insertHintEnabled",
        type: "Bool",
        default: true,
    },
    {
        name: "insertHintUseAccent",
        type: "Bool",
        default: false,
    },
    {
        name: "insertHintColor",
        type: "String",
        default: "#7fc8ff80",
    },
    {
        name: "insertHintGradient",
        type: "String",
        default: "",
    },
    {
        name: "fullscreenBackdropColor",
        type: "String",
        default: "#000000",
    },
    {
        name: "backgroundColor",
        type: "String",
        default: "",
    },
    {
        name: "floatClasses",
        type: "String",
        default: "",
    },
    {
        name: "tileClasses",
        type: "String",
        default: "",
    },
    {
        name: "columnWidthRules",
        type: "String",
        default: "",
    },
    {
        name: "windowRules",
        type: "String",
        default: defaultWindowRules,
    },
    {
        name: "dynamicDesktops",
        type: "Bool",
        default: true, // niri's workspaces
    },
    {
        name: "emptyDesktopAboveFirst",
        type: "Bool",
        default: false, // niri: layout { empty-workspace-above-first }
    },
    {
        name: "desktopAutoBackAndForth",
        type: "Bool",
        default: false, // niri: input { workspace-auto-back-and-forth }
    },
    {
        name: "namedDesktops",
        type: "String",
        default: "", // niri's `workspace "name"`: a JSON list of names; the desktops exist from the start and are never removed
    },
    {
        name: "desktopLayouts",
        type: "String",
        default: "", // niri's `workspace "name" { layout { } }`: a JSON object, the desktop's name -> the layout keys it overrides
    },
    {
        name: "outputOverrides",
        type: "String",
        // niri's `output "name" { layout {} backdrop-color hot-corners }`: a JSON object, the output's name -> { layout,
        // backdropColor, hotCorners }
        default: "",
    },
    {
        name: "desktopBindNames",
        type: "String",
        default: "", // the names the niri binds refer to (a JSON list); the shortcuts "...-named-N" mean the Nth of them
    },
    {
        name: "tiledDesktops",
        type: "String",
        default: ".*",
    },
    {
        name: "hotkeyOverlaySkipAtStartup",
        type: "Bool",
        default: true, // niri's hotkey-overlay skip-at-startup; the overlay still shows once, at Kiri's very first start
    },
    {
        name: "hotkeyOverlayHideNotBound",
        type: "Bool",
        default: false, // niri's hotkey-overlay hide-not-bound
    },
    {
        name: "hotkeyOverlayEntries",
        type: "String",
        // niri's hotkey-overlay-title: a JSON object, an action (or a program's .desktop file) -> a title, true or null
        default: "",
    },
    {
        name: "niriConfigEnabled",
        type: "Bool",
        default: false,
    },
    {
        name: "niriConfig",
        type: "String",
        default: "",
    },
];
// a function, so that code in files that come before this one can ask for the list without a use-before-declaration
function getConfigDef() {
    return configDef;
}
// a number typed into kwinrc by hand (or imported) can be absurd: 99999999999 px of gap overflows KWin's integer geometry
// and throws the windows off the screen. Numbers keep to +-100000, anything that is not a number is the default
function sanitizeConfigNumber(type, value, fallback) {
    if (type !== "UInt" && type !== "Int" && type !== "Double") {
        return value;
    }
    const n = Number(value);
    if (typeof value === "boolean" || value === "" || value === null || value === undefined || !isFinite(n)) {
        return fallback;
    }
    const limit = 100000;
    return Math.min(limit, Math.max(type === "UInt" ? 0 : -limit, n));
}
// the touchpad gesture binds (the `gestureBinds` setting), one per line like `pointerBinds`:
//   <modifiers>+<fingers>+<trigger>=<action>[@<step or "once">]
//   3+SwipeHorizontal=view-scroll        4+SwipeLeft=column-move-left        Meta+4+SwipeRight=focus-right@200
//   MouseBack+3+SwipeLeft=focus-left   (a held mouse button as a modifier)
// The compiled effects (effect-cpp/common/GestureBinds.h) read the same text and must agree with this parser.
var GestureBinds;
(function (GestureBinds) {
    GestureBinds.DEFAULT = defaultGestureBinds;
    GestureBinds.DEFAULT_THRESHOLD = 100;
    // keyboard modifiers, then mouse buttons held while the fingers swipe (the names pointerBinds uses)
    const MODIFIERS = ["Meta", "Ctrl", "Alt", "Shift", "MouseLeft", "MouseRight", "MouseMiddle", "MouseBack", "MouseForward"];
    const DIRECTIONS = ["Left", "Right", "Up", "Down"];
    const AXES = ["Horizontal", "Vertical"];
    const PINCHES = ["In", "Out"];
    let actionNames = null;
    function validActions() {
        if (actionNames === null) {
            const empty = {};
            actionNames = new Set();
            for (const binding of getKeyBindings(empty, empty)) {
                actionNames.add(binding.name);
            }
            for (const binding of getNumKeyBindings(empty, empty)) {
                for (let i = 1; i <= (binding.count ?? 12); i++) {
                    actionNames.add(binding.name.replace("{}", String(i)));
                }
            }
        }
        return actionNames;
    }
    GestureBinds.validActions = validActions;
    function continuousName(action, axis) {
        if (action === "view-scroll" || action === "desktop-switch" || action === "window-drag") {
            return action;
        }
        // "overview" is also a key action (toggle): an axis trigger follows the fingers, a direction toggles
        if (action === "overview" && axis) {
            return "overview";
        }
        return null;
    }
    function parse(text, isAction = name => validActions().has(name)) {
        const binds = [];
        const errors = [];
        const seen = new Set();
        for (const raw of text.split(/[;\r\n]/)) {
            const line = raw.trim();
            if (line === "" || line.startsWith("#")) {
                continue;
            }
            const equals = line.indexOf("=");
            if (equals < 0) {
                errors.push(`${line}: no "=" (expected <fingers>+<trigger>=<action>)`);
                continue;
            }
            const keys = line.substring(0, equals).split("+").map(key => key.trim());
            let action = line.substring(equals + 1).trim();
            let stepText = "";
            const at = action.indexOf("@");
            if (at >= 0) {
                stepText = action.substring(at + 1).trim();
                action = action.substring(0, at).trim();
            }
            const trigger = keys.pop() ?? "";
            const fingersText = keys.pop() ?? "";
            const modifiers = keys;
            const pinch = trigger.startsWith("Pinch");
            if (!pinch && !trigger.startsWith("Swipe")) {
                errors.push(`${line}: unknown trigger "${trigger}" (SwipeLeft, SwipeRight, SwipeUp, SwipeDown, SwipeHorizontal, SwipeVertical, PinchIn, PinchOut)`);
                continue;
            }
            const name = pinch ? trigger : trigger.substring("Swipe".length);
            const axis = !pinch && AXES.includes(name);
            // a plain "Swipe" goes in any direction (no axis lock): the window-drag trigger
            const any = !pinch && name === "";
            if (pinch ? !PINCHES.includes(trigger.substring("Pinch".length)) : (!axis && !any && !DIRECTIONS.includes(name))) {
                errors.push(`${line}: unknown trigger "${trigger}"`);
                continue;
            }
            if (!/^[0-9]+$/.test(fingersText) || Number(fingersText) < 3 || Number(fingersText) > 5) {
                errors.push(`${line}: the finger count (3 to 5) must come right before ${trigger}`);
                continue;
            }
            const badModifier = modifiers.find(modifier => !MODIFIERS.includes(modifier));
            if (badModifier !== undefined) {
                errors.push(`${line}: unknown modifier "${badModifier}" (Meta, Ctrl, Alt, Shift, MouseLeft, MouseRight, MouseMiddle, MouseBack, MouseForward)`);
                continue;
            }
            if (action === "overview-toggle") {
                action = "overview";
            }
            const continuous = continuousName(action, axis);
            let step = 0;
            if (stepText !== "") {
                if (continuous !== null) {
                    errors.push(`${line}: "${action}" follows the fingers, it takes no @step`);
                    continue;
                }
                if (stepText !== "once") {
                    if (!/^[0-9]+$/.test(stepText) || Number(stepText) < 1) {
                        errors.push(`${line}: the step after @ must be a number of units above 0 or "once"`);
                        continue;
                    }
                    step = Number(stepText);
                }
            }
            if (continuous === null && !isAction(action)) {
                errors.push(`${line}: unknown action "${action}"`);
                continue;
            }
            if (continuous === "window-drag" ? !any : (continuous !== null && !axis)) {
                errors.push(`${line}: "${action}" follows the fingers, use ${continuous === "window-drag" ? "Swipe (any direction)" : "SwipeHorizontal or SwipeVertical"}`);
                continue;
            }
            if (any && continuous === null) {
                errors.push(`${line}: a swipe in any direction can only drag the window (window-drag); the other actions need a direction`);
                continue;
            }
            if (continuous !== "window-drag" && ((continuous === "view-scroll" && name !== "Horizontal") || (continuous !== null && continuous !== "view-scroll" && name !== "Vertical"))) {
                errors.push(`${line}: "${action}" needs ${continuous === "view-scroll" ? "SwipeHorizontal" : "SwipeVertical"}`);
                continue;
            }
            const sortedModifiers = MODIFIERS.filter(modifier => modifiers.includes(modifier));
            const id = `${sortedModifiers.join("+")}+${fingersText}+${name === "" ? "Any" : name}`;
            if (seen.has(id)) {
                errors.push(`${line}: ${fingersText}+${trigger} is bound twice, this line is ignored`);
                continue;
            }
            seen.add(id);
            binds.push({ fingers: Number(fingersText), modifiers: sortedModifiers, trigger: name, action, continuous, step });
        }
        return { binds, errors };
    }
    GestureBinds.parse = parse;
    // the old on/off switches keep working: one that is off drops the default line of its gesture
    function migrate(text, scroll, desktopSwitch, overview) {
        const off = new Set();
        if (!scroll) {
            off.add("view-scroll");
        }
        if (!desktopSwitch) {
            off.add("desktop-switch");
        }
        if (!overview) {
            off.add("overview");
        }
        if (off.size === 0) {
            return text;
        }
        return text.split(/[;\r\n]/).filter(raw => {
            const equals = raw.indexOf("=");
            const action = equals < 0 ? "" : raw.substring(equals + 1).trim();
            const trigger = equals < 0 ? "" : raw.substring(0, equals).trim();
            return !(off.has(action) && /Swipe(Horizontal|Vertical)$/.test(trigger));
        }).join("\n");
    }
    GestureBinds.migrate = migrate;
    function effective(config) {
        return parse(migrate(config.gestureBinds, config.gestureScroll, config.gestureDesktopSwitch, config.gestureOverview));
    }
    GestureBinds.effective = effective;
    // what the QML handlers have to register with KWin so that it hands the swipes to the script: kind s (view scroll),
    // d (desktop switch), o (overview) at a finger count and a direction
    function handlers(binds) {
        const out = [];
        for (const bind of binds) {
            if (bind.continuous === null) {
                continue;
            }
            const directions = bind.continuous === "view-scroll" ? ["l", "r"] : bind.continuous === "window-drag" ? ["l", "r", "u", "d"] : ["u", "d"];
            const kind = bind.continuous === "view-scroll" ? "s" : bind.continuous === "desktop-switch" ? "d" : bind.continuous === "window-drag" ? "w" : "o";
            for (const direction of directions) {
                out.push({ f: bind.fingers, d: direction, k: kind });
            }
        }
        return out;
    }
    GestureBinds.handlers = handlers;
})(GestureBinds || (GestureBinds = {}));
// The hotkey overlay (like niri's "Important Hotkeys"): the rows it lists, read live from kglobalaccel so keys changed
// in Plasma's Shortcuts settings show at once. HotkeyOverlay.qml draws them; the list, the filter and the key names
// are made here so they can be tested.
var HotkeyOverlay;
(function (HotkeyOverlay) {
    // niri's default list (src/ui/hotkey_overlay.rs) in its order and words, for Kiri's actions; niri's Quit and
    // Screenshot have no Kiri action
    const DEFAULTS = [
        ["show-hotkey-overlay", trNoop("Show Important Hotkeys")],
        ["window-close", trNoop("Close Focused Window")],
        ["focus-left", trNoop("Focus Column to the Left")],
        ["focus-right", trNoop("Focus Column to the Right")],
        ["column-move-left", trNoop("Move Column Left")],
        ["column-move-right", trNoop("Move Column Right")],
        ["desktop-next", trNoop("Switch Desktop Down")],
        ["desktop-previous", trNoop("Switch Desktop Up")],
        ["column-move-to-next-desktop", trNoop("Move Column to Desktop Down")],
        ["column-move-to-previous-desktop", trNoop("Move Column to Desktop Up")],
        ["cycle-preset-widths", trNoop("Switch Preset Column Widths")],
        ["column-width-maximize", trNoop("Maximize Column")],
        ["window-consume-or-expel-left", trNoop("Consume or Expel Window Left")],
        ["window-consume-or-expel-right", trNoop("Consume or Expel Window Right")],
        ["window-toggle-floating", trNoop("Move Window Between Floating and Tiling")],
        ["window-switch-focus-floating-tiling", trNoop("Switch Focus Between Floating and Tiling")],
        ["overview", trNoop("Open the Overview")],
    ];
    const MODIFIERS = [
        [0x10000000, "Meta"],
        [0x04000000, "Ctrl"],
        [0x08000000, "Alt"],
        [0x02000000, "Shift"],
        [0x20000000, "Num"],
    ];
    const MODIFIER_MASK = 0xfe000000;
    // Qt::Key names as Plasma's settings show them, for the keys that are not a character
    const KEY_NAMES = {
        0x01000000: "Esc", 0x01000001: "Tab", 0x01000002: "Tab", 0x01000003: "Backspace", 0x01000004: "Enter",
        0x01000005: "Enter", 0x01000006: "Ins", 0x01000007: "Del", 0x01000008: "Pause", 0x01000009: "Print",
        0x0100000a: "SysReq", 0x01000010: "Home", 0x01000011: "End", 0x01000012: "Left", 0x01000013: "Up",
        0x01000014: "Right", 0x01000015: "Down", 0x01000016: "PgUp", 0x01000017: "PgDown", 0x01000020: "Shift",
        0x01000021: "Ctrl", 0x01000022: "Meta", 0x01000023: "Alt", 0x01000024: "CapsLock", 0x01000025: "NumLock",
        0x01000026: "ScrollLock", 0x01000055: "Menu", 0x01000058: "Help", 0x01000061: "Back", 0x01000062: "Forward",
        0x01000063: "Stop", 0x01000064: "Refresh", 0x01000070: "Volume Down", 0x01000071: "Volume Mute",
        0x01000072: "Volume Up", 0x01000080: "Media Play", 0x01000081: "Media Stop", 0x01000082: "Media Previous",
        0x01000083: "Media Next", 0x01000085: "Media Pause", 0x01000086: "Play/Pause", 0x01000090: "Home Page",
        0x01000091: "Favorites", 0x01000092: "Search", 0x010000a0: "Mail", 0x010000a1: "Media", 0x010000a2: "Launch (0)",
        0x010000a3: "Launch (1)", 0x010000b2: "Brightness Up", 0x010000b3: "Brightness Down",
        0x010000b4: "Keyboard Light On/Off", 0x010000b5: "Keyboard Brightness Up", 0x010000b6: "Keyboard Brightness Down",
        0x010000b7: "Power Off", 0x010000b9: "Eject", 0x010000bb: "WWW", 0x010000cb: "Calculator", 0x010000ce: "Close",
        0x010000cf: "Copy", 0x010000d0: "Cut", 0x010000d1: "Display", 0x010000d5: "Explorer", 0x010000e2: "Paste",
        0x010000e3: "Phone", 0x010000e4: "Calendar", 0x010000ea: "Save", 0x010000f0: "Terminal", 0x010000f1: "Tools",
        0x010000f6: "Zoom In", 0x010000f7: "Zoom Out", 0x010000f9: "Messenger", 0x010000fe: "Battery",
        0x010000ff: "Bluetooth", 0x01000100: "WLAN", 0x01000108: "Hibernate", 0x0100010c: "Suspend",
        0x01000110: "Touchpad Toggle", 0x01000111: "Touchpad On", 0x01000112: "Touchpad Off", 0x01000113: "Microphone Mute",
        0x01000121: "Open", 0x01000122: "Find", 0x01000123: "Undo", 0x01000124: "Redo", 0x01020004: "Sleep",
        0x20: "Space",
    };
    // one key code as the names of its parts: 0x12000048 -> ["Meta", "Shift", "H"]
    function keyParts(code) {
        const parts = MODIFIERS.filter(([mask]) => (code & mask) !== 0).map(([, name]) => name);
        const key = code & ~MODIFIER_MASK;
        if (key >= 0x01000030 && key <= 0x01000052) {
            parts.push("F" + (key - 0x01000030 + 1));
        }
        else if (KEY_NAMES[key] !== undefined) {
            parts.push(KEY_NAMES[key]);
        }
        else if (key > 0x20 && key < 0x110000 && key < 0x01000000) {
            parts.push(String.fromCodePoint(key).toUpperCase());
        }
        else {
            parts.push("0x" + key.toString(16));
        }
        return parts;
    }
    HotkeyOverlay.keyParts = keyParts;
    // a key bound in both spellings (Kiri registers "Meta+?" next to "Meta+Shift+/", see shiftedSymbolVariant) is
    // one key to the user: the spelling of the keycap is kept
    function displayKeys(codes) {
        const variants = new Set(codes.map(code => shiftedSymbolVariant(code)).filter(code => code !== undefined));
        const unique = codes.filter((code, i) => codes.indexOf(code) === i && !variants.has(code));
        return unique.map(keyParts);
    }
    HotkeyOverlay.displayKeys = displayKeys;
    // The setting hotkeyOverlayEntries, like niri's hotkey-overlay-title: a JSON object, the id of an action (Kiri's
    // name, or the .desktop file of a program) -> a title (shown with it, added when it is not in the list), true
    // (shown with its own title) or null (hidden).
    function parseEntries(text) {
        const result = new Map();
        try {
            const parsed = JSON.parse(text);
            if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
                for (const id of Object.keys(parsed)) {
                    const value = parsed[id];
                    if (value === null || typeof value === "boolean" || typeof value === "string") {
                        result.set(id, value);
                    }
                }
            }
        }
        catch (error) {
        }
        return result;
    }
    HotkeyOverlay.parseEntries = parseEntries;
    function infoKeys(info) {
        return plainKeys(info[6]);
    }
    // kiri-mode's .desktop file: its shortcut switches between Kiri and Plasma, not a program to show
    const MODE_DESKTOP_FILE = "kiri-mode.desktop";
    // `kiri`: the infos of Kiri's component; `others`: the infos of every other component, one list per component.
    // Keys of other components that Kiri also has are left out: Kiri switched those actions off while it runs.
    // Like niri: its default actions, then the ones with a title of their own, then the programs started with a Meta
    // key; the first key of an action is the one shown.
    function buildModel(kiri, others, hideNotBound, entries) {
        const custom = parseEntries(entries);
        const kiriInfos = new Map();
        const kiriKeys = new Set();
        for (const info of kiri) {
            kiriInfos.set(String(info[0]), info);
            infoKeys(info).forEach(key => kiriKeys.add(key));
        }
        const rows = [];
        const add = (row, bound) => {
            if ((bound || !hideNotBound) && !rows.some(other => other.id === row.id)) {
                rows.push(row);
            }
        };
        const titleOf = (id, title) => {
            const own = custom.get(id);
            return typeof own === "string" && own !== "" ? own : title;
        };
        const kiriRow = (id, title) => {
            const info = kiriInfos.get(id);
            const keys = info === undefined ? [] : displayKeys(infoKeys(info));
            return [{ id: id, title: titleOf(id, title), keys: keys.length > 0 ? keys[0] : [], kiri: true, component: KGlobalAccel.component }, keys.length > 0];
        };
        for (const [id, title] of DEFAULTS) {
            if (custom.get(id) !== null) {
                add(...kiriRow(id, tr(title)));
            }
        }
        for (const [id, value] of custom) {
            const info = kiriInfos.get(id);
            if (value !== null && value !== false && info !== undefined) {
                const description = String(info[1]);
                const colon = description.indexOf(": ");
                const own = colon < 0 ? description : description.substring(colon + 2);
                add(...kiriRow(id, trLanguage() === "en" ? own.substring(0, 1).toUpperCase() + own.substring(1) : own));
            }
        }
        // programs: kglobalaccel's "_launch" of an application with a key that has Meta in it
        const programs = [];
        for (const infos of others) {
            for (const info of infos) {
                const component = String(info[2]);
                const id = component + "/" + String(info[0]);
                if (component === KGlobalAccel.component || !component.endsWith(".desktop") || String(info[0]) !== "_launch") {
                    continue;
                }
                const keys = displayKeys(infoKeys(info).filter(key => !kiriKeys.has(key)));
                const wanted = custom.get(component);
                if (wanted === null || keys.length === 0 || (component === MODE_DESKTOP_FILE && wanted === undefined)
                    || (wanted === undefined && !keys.some(key => key.includes("Meta")))) {
                    continue;
                }
                const name = String(info[3]) || component;
                programs.push({ id: id, title: typeof wanted === "string" && wanted !== "" ? wanted : trc("The title of a program's key in the hotkey overlay, like niri's \"Spawn\"; %1 is the name of the program", "Spawn %1", name), keys: keys[0], kiri: false, component: component });
            }
        }
        programs.sort((a, b) => a.title.localeCompare(b.title));
        programs.forEach(row => add(row, true));
        return rows;
    }
    HotkeyOverlay.buildModel = buildModel;
    // the actions that only the effects trigger, not meant to be bound (their description starts with "Kiri internal")
    function isInternal(id, description) {
        return id.startsWith("gesture-hint-") || id === "window-drag-toggle-floating" || id === "view-scroll-pointer" || id === "focus-output-at-pointer" || description.startsWith("Kiri internal");
    }
    // "Move: consume window into column (niri's x)" -> "Consume Window into Column": the style of niri's list; the
    // English style only (other languages have their own rules for capitals)
    const SMALL_WORDS = new Set(["a", "an", "and", "as", "for", "from", "in", "into", "of", "on", "or", "the", "to", "with"]);
    function overlayTitle(description) {
        const colon = description.indexOf(": ");
        const text = (colon < 0 ? description : description.substring(colon + 2)).replace(/\s*\([^)]*\)/g, "");
        if (trLanguage() !== "en") {
            return text.substring(0, 1).toUpperCase() + text.substring(1);
        }
        return text.split(" ").filter(word => word !== "")
            .map((word, i) => i > 0 && SMALL_WORDS.has(word) ? word : word.substring(0, 1).toUpperCase() + word.substring(1))
            .join(" ");
    }
    HotkeyOverlay.overlayTitle = overlayTitle;
    // What a search looks through: the rows shown plus every other action of Kiri that has a key (with the keys it has
    // now), titled in the same style. Titles that would be the same get their group behind them. Internal actions
    // (not meant to be bound) are left out.
    function buildAll(kiri, shown) {
        const all = shown.filter(row => row.keys.length > 0);
        const groups = new Map();
        for (const info of kiri) {
            const id = String(info[0]);
            const description = String(info[1]);
            if (isInternal(id, description) || all.some(row => row.id === id)) {
                continue;
            }
            const keys = displayKeys(infoKeys(info));
            if (keys.length > 0) {
                all.push({ id: id, title: overlayTitle(description), keys: keys[0], kiri: true, component: KGlobalAccel.component });
                const colon = description.indexOf(": ");
                groups.set(id, colon < 0 ? "" : description.substring(0, colon));
            }
        }
        for (const row of all) {
            const group = groups.get(row.id);
            if (group && all.some(other => other !== row && other.title === row.title)) {
                row.title += " (" + group + ")";
            }
        }
        return all;
    }
    HotkeyOverlay.buildAll = buildAll;
    function keyText(keys) {
        return keys.join(" + ");
    }
    HotkeyOverlay.keyText = keyText;
    // like KRunner: every word typed must be found in the title or the keys ("close", "meta h", "Shift+/")
    function filter(rows, query) {
        const words = query.toLowerCase().split(/\s+/).filter(word => word !== "");
        return rows.filter(row => {
            const text = (row.title + " " + row.keys.join("+") + " " + row.keys.join(" ")).toLowerCase();
            return words.every(word => text.includes(word));
        });
    }
    HotkeyOverlay.filter = filter;
    // the rows spread over `count` columns, the first ones filled first
    function columns(rows, count) {
        const size = Math.max(1, Math.ceil(rows.length / Math.max(1, count)));
        const result = [];
        for (let i = 0; i < rows.length; i += size) {
            result.push(rows.slice(i, i + size));
        }
        return result;
    }
    HotkeyOverlay.columns = columns;
    // D-Bus replies come as list-like objects (not JS arrays) of {value} wrappers, depending on the type: plain values
    function plainValue(value) {
        if (value === null || typeof value !== "object") {
            return value;
        }
        if (typeof value.length === "number") {
            return Array.from(value, plainValue);
        }
        if ("value" in value) {
            return plainValue(value.value);
        }
        return value;
    }
    HotkeyOverlay.plainValue = plainValue;
    // reads Kiri's and every other component's shortcuts from kglobalaccel; `done` gets the model and the rows a search looks through (never fails: a
    // component that does not answer is left out)
    function collect(hideNotBound, entries, done) {
        const call = (path, member, resolve) => kglobalaccel.call(path, member === "allComponents" ? "org.kde.KGlobalAccel" : KGlobalAccel.componentIface, member, [], [], resolve);
        call(KGlobalAccel.path, "allComponents", (paths) => {
            const list = plainValue(paths);
            const componentPaths = Array.isArray(list) ? list.map(String) : [];
            const kiriPath = "/component/" + KGlobalAccel.component;
            if (!componentPaths.includes(kiriPath)) {
                componentPaths.push(kiriPath);
            }
            const replies = new Map();
            let pending = componentPaths.length;
            for (const path of componentPaths) {
                call(path, "allShortcutInfos", (infos) => {
                    const list = plainValue(infos);
                    replies.set(path, Array.isArray(list) ? list.filter(Array.isArray) : []);
                    pending--;
                    if (pending > 0) {
                        return;
                    }
                    const others = componentPaths.filter(other => other !== kiriPath).map(other => replies.get(other));
                    const shown = buildModel(replies.get(kiriPath), others, hideNotBound, entries);
                    done(shown, buildAll(replies.get(kiriPath), shown));
                });
            }
        });
    }
    HotkeyOverlay.collect = collect;
    // Shown at the start of the script: the very first time, and every start unless hotkeyOverlaySkipAtStartup
    // (niri's skip-at-startup) is on.
    function showNow(skipSetting, shownBefore) {
        return !shownBefore || !skipSetting;
    }
    HotkeyOverlay.showNow = showNow;
})(HotkeyOverlay || (HotkeyOverlay = {}));
class Actions {
    constructor(config) {
        this.config = config;
        this.focusLeft = (cm, dm, window, column, grid) => {
            const leftColumn = grid.getLeftColumn(column);
            if (leftColumn === null) {
                return;
            }
            leftColumn.getWindowToFocus().focus();
        };
        this.focusRight = (cm, dm, window, column, grid) => {
            const rightColumn = grid.getRightColumn(column);
            if (rightColumn === null) {
                return;
            }
            rightColumn.getWindowToFocus().focus();
        };
        this.focusUp = (cm, dm, window, column, grid) => {
            const aboveWindow = column.getAboveWindow(window);
            if (aboveWindow === null) {
                return;
            }
            aboveWindow.focus();
        };
        this.focusDown = (cm, dm, window, column, grid) => {
            const belowWindow = column.getBelowWindow(window);
            if (belowWindow === null) {
                return;
            }
            belowWindow.focus();
        };
        this.focusNext = (cm, dm, window, column, grid) => {
            const belowWindow = column.getBelowWindow(window);
            if (belowWindow !== null) {
                belowWindow.focus();
            }
            else {
                const rightColumn = grid.getRightColumn(column);
                if (rightColumn === null) {
                    return;
                }
                rightColumn.getFirstWindow().focus();
            }
        };
        this.focusPrevious = (cm, dm, window, column, grid) => {
            const aboveWindow = column.getAboveWindow(window);
            if (aboveWindow !== null) {
                aboveWindow.focus();
            }
            else {
                const leftColumn = grid.getLeftColumn(column);
                if (leftColumn === null) {
                    return;
                }
                leftColumn.getLastWindow().focus();
            }
        };
        this.focusStart = (cm, dm) => {
            const desktop = dm.getCurrentDesktop();
            if (desktop === undefined) {
                return;
            }
            const grid = desktop.grid;
            const firstColumn = grid.getFirstColumn();
            if (firstColumn === null) {
                return;
            }
            firstColumn.getWindowToFocus().focus();
        };
        this.focusEnd = (cm, dm) => {
            const desktop = dm.getCurrentDesktop();
            if (desktop === undefined) {
                return;
            }
            const grid = desktop.grid;
            const lastColumn = grid.getLastColumn();
            if (lastColumn === null) {
                return;
            }
            lastColumn.getWindowToFocus().focus();
        };
        this.focusColumnRightOrFirst = (cm, dm, window, column, grid) => {
            (grid.getRightColumn(column) ?? grid.getFirstColumn()).getWindowToFocus().focus();
        };
        this.focusColumnLeftOrLast = (cm, dm, window, column, grid) => {
            (grid.getLeftColumn(column) ?? grid.getLastColumn()).getWindowToFocus().focus();
        };
        this.focusWindowDownOrColumnLeft = (cm, dm, window, column, grid) => {
            const below = column.getBelowWindow(window);
            (below ?? grid.getLeftColumn(column)?.getWindowToFocus())?.focus();
        };
        this.focusWindowDownOrColumnRight = (cm, dm, window, column, grid) => {
            const below = column.getBelowWindow(window);
            (below ?? grid.getRightColumn(column)?.getWindowToFocus())?.focus();
        };
        this.focusWindowUpOrColumnLeft = (cm, dm, window, column, grid) => {
            const above = column.getAboveWindow(window);
            (above ?? grid.getLeftColumn(column)?.getWindowToFocus())?.focus();
        };
        this.focusWindowUpOrColumnRight = (cm, dm, window, column, grid) => {
            const above = column.getAboveWindow(window);
            (above ?? grid.getRightColumn(column)?.getWindowToFocus())?.focus();
        };
        this.focusWindowTop = (cm, dm, window, column, grid) => {
            column.getFirstWindow().focus();
        };
        this.focusWindowBottom = (cm, dm, window, column, grid) => {
            column.getLastWindow().focus();
        };
        this.focusWindowDownOrTop = (cm, dm, window, column, grid) => {
            (column.getBelowWindow(window) ?? column.getFirstWindow()).focus();
        };
        this.focusWindowUpOrBottom = (cm, dm, window, column, grid) => {
            (column.getAboveWindow(window) ?? column.getLastWindow()).focus();
        };
        this.focusWindowInColumn = (index, cm, dm, window, column, grid) => {
            const windows = column.getWindows();
            windows[Math.min(index, windows.length - 1)].focus();
        };
        this.focusWindowOrDesktopDown = (cm, dm, window, column, grid) => {
            const below = column.getBelowWindow(window);
            if (below !== null) {
                below.focus();
            }
            else {
                Actions.switchDesktop(1, dm);
            }
        };
        this.focusWindowOrDesktopUp = (cm, dm, window, column, grid) => {
            const above = column.getAboveWindow(window);
            if (above !== null) {
                above.focus();
            }
            else {
                Actions.switchDesktop(-1, dm);
            }
        };
        this.windowMoveDownOrToDesktopDown = (cm, dm, window, column, grid) => {
            if (column.getBelowWindow(window) !== null) {
                column.moveWindowDown(window);
            }
            else {
                this.windowMoveToNextDesktop(cm, dm, window, column, grid);
            }
        };
        this.windowMoveUpOrToDesktopUp = (cm, dm, window, column, grid) => {
            if (column.getAboveWindow(window) !== null) {
                column.moveWindowUp(window);
            }
            else {
                this.windowMoveToPreviousDesktop(cm, dm, window, column, grid);
            }
        };
        // niri's swap-window-left/right
        this.swapWindowLeft = (cm, dm, window, column, grid, focus = true) => {
            this.swapWindow(window, column, grid, grid.getLeftColumn(column), true, focus);
        };
        this.swapWindowRight = (cm, dm, window, column, grid, focus = true) => {
            this.swapWindow(window, column, grid, grid.getRightColumn(column), false, focus);
        };
        // niri's focus=false on the move-column actions
        this.columnMoveNoFocus = (kind, cm, dm, window, column, grid) => {
            const before = grid.getLeftColumn(column);
            let target;
            let towardsRight;
            if (typeof kind === "number") {
                target = grid.getColumnAtIndex(kind) ?? grid.getLastColumn();
                towardsRight = target !== null && target.isToTheRightOf(column);
            }
            else {
                towardsRight = kind === "right" || kind === "end";
            }
            const neighbour = towardsRight ? grid.getRightColumn(column) : grid.getLeftColumn(column);
            if (kind === "left") {
                this.columnMoveLeft(cm, dm, window, column, grid);
            }
            else if (kind === "right") {
                this.columnMoveRight(cm, dm, window, column, grid);
            }
            else if (kind === "start") {
                this.columnMoveStart(cm, dm, window, column, grid);
            }
            else if (kind === "end") {
                this.columnMoveEnd(cm, dm, window, column, grid);
            }
            else {
                this.columnMoveToColumn(kind, cm, dm, window, column, grid);
            }
            if (neighbour !== null && grid.getLeftColumn(column) !== before) {
                this.focusColumn(neighbour, grid);
            }
        };
        this.windowMoveVerticalNoFocus = (up, cm, dm, window, column, grid) => {
            const neighbour = up ? column.getAboveWindow(window) : column.getBelowWindow(window);
            if (neighbour === null) {
                return;
            }
            if (up) {
                column.moveWindowUp(window);
            }
            else {
                column.moveWindowDown(window);
            }
            neighbour.focus();
        };
        this.columnDisplayNormal = (cm, dm, window, column, grid) => {
            column.setTabbed(false);
        };
        this.columnDisplayTabbed = (cm, dm, window, column, grid) => {
            column.setTabbed(true);
        };
        this.focusWindowPrevious = (cm, dm, scope = "all", appOnly = false) => {
            const previous = cm.findPreviousFocused(scope, appOnly);
            if (previous !== null) {
                KiriFocus.mark(previous);
                activateWindow(previous, "actions");
            }
        };
        this.windowToggleMark = (cm, dm) => {
            if (Workspace.activeWindow !== null) {
                cm.toggleMark(Workspace.activeWindow);
            }
        };
        this.focusMark = (forward, cm, dm) => {
            const marked = cm.findMark(forward);
            if (marked !== null) {
                KiriFocus.mark(marked);
                activateWindow(marked, "actions");
            }
        };
        this.focusFloating = (cm, dm) => {
            const floating = cm.findLastFocusedFloating();
            if (floating !== null) {
                KiriFocus.mark(floating);
                activateWindow(floating, "actions");
            }
        };
        this.focusTiling = (cm, dm) => {
            const desktop = dm.getCurrentDesktop();
            const window = desktop === undefined ? null : desktop.grid.getLastFocusedWindow();
            if (window !== null) {
                window.focus();
            }
        };
        this.switchFocusFloatingTiling = (cm, dm) => {
            const active = Workspace.activeWindow;
            if (active !== null && cm.isUserFloating(active)) {
                this.focusTiling(cm, dm);
            }
            else {
                this.focusFloating(cm, dm);
            }
        };
        this.windowMoveToFloating = (cm, dm) => {
            if (Workspace.activeWindow !== null && cm.findTiledWindow(Workspace.activeWindow) !== null) {
                cm.toggleFloatingClient(Workspace.activeWindow);
            }
        };
        this.windowMoveToTiling = (cm, dm) => {
            if (Workspace.activeWindow !== null && cm.isUserFloating(Workspace.activeWindow)) {
                cm.toggleFloatingClient(Workspace.activeWindow);
            }
        };
        this.windowMoveLeft = (cm, dm, window, column, grid) => {
            if (column.getWindowCount() === 1) {
                // move from own column into existing column
                const leftColumn = grid.getLeftColumn(column);
                if (leftColumn === null) {
                    return;
                }
                window.moveToColumn(leftColumn, true, 0 /* FocusPassing.Type.None */);
                grid.desktop.autoAdjustScroll();
            }
            else {
                // move from shared column into own column
                const newColumn = new Column(grid, grid.getLeftColumn(column));
                window.moveToColumn(newColumn, true, 0 /* FocusPassing.Type.None */);
            }
        };
        this.windowMoveRight = (cm, dm, window, column, grid, bottom = true) => {
            if (column.getWindowCount() === 1) {
                // move from own column into existing column
                const rightColumn = grid.getRightColumn(column);
                if (rightColumn === null) {
                    return;
                }
                window.moveToColumn(rightColumn, bottom, 0 /* FocusPassing.Type.None */);
                grid.desktop.autoAdjustScroll();
            }
            else {
                // move from shared column into own column
                const newColumn = new Column(grid, column);
                window.moveToColumn(newColumn, true, 0 /* FocusPassing.Type.None */);
            }
        };
        // niri's consume-or-expel-window-left/right: a window alone in its column goes to the bottom of the neighbour, which
        // keeps its width; one of several gets a column of its own with the width of the one it leaves
        this.windowConsumeOrExpelLeft = (cm, dm, window, column, grid) => {
            grid.consumeOrExpel(window, true);
        };
        this.windowConsumeOrExpelRight = (cm, dm, window, column, grid) => {
            grid.consumeOrExpel(window, false);
        };
        this.windowConsumeIntoColumn = (cm, dm, window, column, grid) => {
            const rightColumn = grid.getRightColumn(column);
            if (rightColumn === null) {
                return;
            }
            rightColumn.getFirstWindow().moveToColumn(column, true, 0 /* FocusPassing.Type.None */);
            grid.desktop.autoAdjustScroll();
        };
        // niri's expel-window-from-column
        this.windowExpelFromColumn = (cm, dm, window, column, grid) => {
            if (column.getWindowCount() === 1) {
                return;
            }
            const expelled = column.getLastWindow();
            if (expelled.isFocused()) {
                const above = column.getAboveWindow(expelled);
                if (above !== null) {
                    above.focus();
                }
            }
            const newColumn = new Column(grid, column);
            newColumn.setWidth(column.getRegularWidth(), false);
            expelled.moveToColumn(newColumn, true, 0 /* FocusPassing.Type.None */);
            grid.desktop.autoAdjustScroll();
        };
        // TODO (optimization): only arrange moved windows
        this.windowMoveUp = (cm, dm, window, column, grid) => {
            column.moveWindowUp(window);
        };
        // TODO (optimization): only arrange moved windows
        this.windowMoveDown = (cm, dm, window, column, grid) => {
            column.moveWindowDown(window);
        };
        this.windowMoveNext = (cm, dm, window, column, grid) => {
            const canMoveDown = window !== column.getLastWindow();
            if (canMoveDown) {
                column.moveWindowDown(window);
            }
            else {
                this.windowMoveRight(cm, dm, window, column, grid, false);
            }
        };
        this.windowMovePrevious = (cm, dm, window, column, grid) => {
            const canMoveUp = window !== column.getFirstWindow();
            if (canMoveUp) {
                column.moveWindowUp(window);
            }
            else {
                this.windowMoveLeft(cm, dm, window, column, grid);
            }
        };
        this.windowMoveStart = (cm, dm, window, column, grid) => {
            const newColumn = new Column(grid, null);
            window.moveToColumn(newColumn, true, 0 /* FocusPassing.Type.None */);
        };
        this.windowMoveEnd = (cm, dm, window, column, grid) => {
            const newColumn = new Column(grid, grid.getLastColumn());
            window.moveToColumn(newColumn, true, 0 /* FocusPassing.Type.None */);
        };
        this.windowHeightIncreaseUp = (cm, dm, window, column, grid) => {
            window.column.tradeWindowHeight(window, this.config.verticalResizeStep, true);
        };
        this.windowHeightIncreaseDown = (cm, dm, window, column, grid) => {
            window.column.tradeWindowHeight(window, this.config.verticalResizeStep, false);
        };
        this.windowToggleFloating = (cm, dm) => {
            if (Workspace.activeWindow === null) {
                return;
            }
            cm.toggleFloatingClient(Workspace.activeWindow);
        };
        this.windowToggleWindowedFullScreen = (cm, dm, window, column, grid) => {
            window.toggleWindowedFullScreen();
        };
        this.columnMoveLeft = (cm, dm, window, column, grid) => {
            grid.moveColumnLeft(column);
        };
        this.columnMoveRight = (cm, dm, window, column, grid) => {
            grid.moveColumnRight(column);
        };
        this.columnMoveStart = (cm, dm, window, column, grid) => {
            grid.moveColumn(column, null);
        };
        this.columnMoveEnd = (cm, dm, window, column, grid) => {
            grid.moveColumn(column, grid.getLastColumn());
        };
        this.columnToggleTabbed = (cm, dm, window, column, grid) => {
            column.toggleTabbed();
        };
        this.columnTogglePinStart = (cm, dm, window, column, grid) => {
            grid.togglePin(column, false);
        };
        this.columnTogglePinEnd = (cm, dm, window, column, grid) => {
            grid.togglePin(column, true);
        };
        this.columnWidthIncrease = (cm, dm, window, column, grid) => {
            grid.desktop.profile.columnResizer.increaseWidth(column);
        };
        this.columnWidthDecrease = (cm, dm, window, column, grid) => {
            grid.desktop.profile.columnResizer.decreaseWidth(column);
        };
        this.columnWidthStep = (percent, cm, dm, window, column, grid) => {
            const desktop = grid.desktop;
            const full = desktop.tilingArea.width + grid.config.gapsInnerHorizontal;
            column.widthBeforeMaximize = undefined;
            column.setWidth(column.getWidth() + Math.round(full * percent / 100), true, false, true);
        };
        // niri's set-column-width and set-window-width with a size
        this.columnWidthSet = (change, cm, dm, window, column, grid) => {
            const gap = grid.config.gapsInnerHorizontal;
            const full = grid.desktop.tilingArea.width + gap;
            column.widthBeforeMaximize = undefined;
            column.setWidth(change.resolve(column.getWidth(), full, gap), true, false, true);
            column.fixedWidth = !change.percent;
        };
        this.windowHeightSet = (change, cm, dm, window, column, grid) => {
            const gap = grid.config.gapsInnerVertical;
            const full = grid.desktop.tilingArea.height + gap;
            column.setFixedHeight(window, change.resolve(window.height, full, gap), null);
        };
        this.floatingSizeSet = (horizontal, change, cm, active) => {
            cm.setFloatingSize(active, horizontal, change);
        };
        this.floatingSizeStep = (horizontal, percent, cm, active) => {
            cm.adjustFloatingSize(active, horizontal, percent);
        };
        this.floatingSizePreset = (horizontal, forwards, cm, active) => {
            const area = Workspace.clientArea(0 /* ClientAreaOption.PlacementArea */, active.output, Clients.getKwinDesktopApprox(active));
            const presets = horizontal ?
                this.config.floatingPresetWidths.getOrdered(area.width) :
                this.config.floatingPresetHeights.getOrdered(area.height);
            cm.cycleFloatingSizePreset(active, horizontal, forwards, presets);
        };
        this.windowHeightStep = (percent, cm, dm, window, column, grid) => {
            const full = grid.desktop.tilingArea.height + grid.config.gapsInnerVertical;
            column.setFixedHeight(window, window.height + Math.round(full * percent / 100), null);
        };
        this.windowSetMaximizedToEdges = (maximize, cm, dm, window, column, grid) => {
            if (window.client.isMaximizeRequested() !== maximize) {
                window.client.setMaximize(maximize, maximize);
            }
        };
        // like niri's maximize-column
        this.columnWidthMaximize = (cm, dm, window, column, grid) => {
            const desktop = grid.desktop;
            const fullWidth = Math.min(Math.max(desktop.tilingArea.width, column.getMinWidth()), column.getMaxWidth());
            // the area can be fractional (165 % scale) while KWin snaps the frame to whole pixels, so match within 1 px
            const isFull = () => Math.abs(column.getWidth() - fullWidth) < 1;
            if (column.isAutoFullWidth()) {
                // maximizeSingleColumn made it full width: the shortcut takes it back to its own width, which counts as the
                // user's choice from now on
                column.widthBeforeMaximize = undefined;
                column.setWidth(column.getRegularWidth(), true, false, true);
                desktop.scrollCenterVisible(column);
                return;
            }
            const mode = window.client.getMaximizedMode() ?? 0 /* MaximizedMode.Unmaximized */;
            if (window.fillsWidth() && mode !== 0 /* MaximizedMode.Unmaximized */) {
                // KWin keeps the window maximized in the grid and the full area pins its frame: niri has no such state, so
                // the column goes back to its own width first
                window.client.setMaximize(false, false);
                if (!isFull()) {
                    desktop.scrollCenterVisible(column);
                    return;
                }
            }
            if (isFull() && column.widthBeforeMaximize !== undefined) {
                const restoreWidth = column.widthBeforeMaximize;
                column.widthBeforeMaximize = undefined;
                column.setWidth(restoreWidth, true, false, true);
            }
            else if (!isFull()) {
                column.widthBeforeMaximize = column.getWidth();
                column.setWidth(fullWidth, true);
            }
            else if (!window.fillsWidth()) {
                // full width and nothing to go back to: niri's default column width
                const area = desktop.tilingArea.width;
                const getDefault = desktop.profile.defaultColumnWidth;
                let target = getDefault === null ? null : getDefault(area);
                if (target === null && window.client.preferredWidth !== fullWidth) {
                    target = window.client.preferredWidth;
                }
                if (target === null) {
                    target = Math.floor((area - grid.config.gapsInnerHorizontal) / 2);
                }
                target = Math.min(Math.max(target, column.getMinWidth()), column.getMaxWidth());
                if (Math.abs(target - fullWidth) >= 1) {
                    column.setWidth(target, true, false, true);
                }
            }
            desktop.scrollCenterVisible(column);
        };
        // window-tile-*: a floating window is tiled first (a floating one is the active window, not a grid one)
        this.tiledFromFloatingNow = false;
        this.windowTileEnter = (cm, dm) => {
            const active = Workspace.activeWindow;
            this.tiledFromFloatingNow = active !== null && cm.isUserFloating(active);
            if (this.tiledFromFloatingNow) {
                cm.toggleFloatingClient(active);
            }
        };
        // left and right: the column takes half the width and the view puts it against that edge; up: the column takes the
        // full width; down: back to the width it had before, or to floating when the tiling began from floating
        this.windowTile = (direction, cm, dm, window, column, grid) => {
            const desktop = grid.desktop;
            if (this.tiledFromFloatingNow) {
                column.tiledFromFloating = true;
                this.tiledFromFloatingNow = false;
            }
            if (direction === "down") {
                if (column.tiledFromFloating) {
                    column.tiledFromFloating = false;
                    column.widthBeforeTile = undefined;
                    cm.toggleFloatingClient(window.client.kwinClient);
                    return;
                }
                const back = column.widthBeforeTile ?? column.widthBeforeMaximize;
                column.widthBeforeTile = undefined;
                column.widthBeforeMaximize = undefined;
                if (back !== undefined) {
                    column.setWidth(back, true, false, true);
                    desktop.scrollCenterVisible(column);
                }
                return;
            }
            if (column.widthBeforeTile === undefined) {
                column.widthBeforeTile = column.widthBeforeMaximize ?? column.getWidth();
            }
            if (direction === "up") {
                column.setWidth(Math.min(Math.max(desktop.tilingArea.width, column.getMinWidth()), column.getMaxWidth()), true);
                desktop.scrollCenterVisible(column);
                return;
            }
            const half = Math.floor((desktop.tilingArea.width - grid.config.gapsInnerHorizontal) / 2);
            column.setWidth(Math.min(Math.max(half, column.getMinWidth()), column.getMaxWidth()), true);
            const left = direction === "left" ? column.getLeft() : column.getRight() - desktop.tilingArea.width;
            desktop.setScroll(left, true);
        };
        // like niri's maximize-window-to-edges
        this.windowMaximizeToEdges = (cm, dm, window, column, grid) => {
            const maximized = window.client.isMaximizeRequested();
            window.client.setMaximize(!maximized, !maximized);
        };
        this.columnWidthMinimize = (cm, dm, window, column, grid) => {
            grid.desktop.profile.columnResizer.minimizeWidth(column);
        };
        this.cyclePresetWidths = (cm, dm, window, column, grid) => {
            this.leaveMaximized(window, column, grid);
            grid.desktop.profile.presetWidths.cycle(column, true);
        };
        this.cyclePresetWidthsReverse = (cm, dm, window, column, grid) => {
            this.leaveMaximized(window, column, grid);
            grid.desktop.profile.presetWidths.cycle(column, false);
        };
        this.columnWidthExpand = (cm, dm, window, column, grid) => {
            const desktop = grid.desktop;
            const visibleRange = desktop.getCurrentVisibleRange();
            if (!Range.contains(visibleRange, column)) {
                return;
            }
            const left = grid.getLeftmostVisibleColumn(visibleRange);
            const right = grid.getRightmostVisibleColumn(visibleRange);
            if (left === null || right === null) {
                return;
            }
            if (left === column && right === column) {
                this.columnWidthMaximize(cm, dm, window, column, grid);
                return;
            }
            const freeSpace = visibleRange.getWidth() - (right.getRight() - left.getLeft());
            column.widthBeforeMaximize = undefined;
            column.setWidth(column.getWidth() + freeSpace, true);
            desktop.scrollCenterVisible(column);
        };
        this.windowHeightCyclePresets = (cm, dm, window, column, grid) => {
            this.cycleHeight(window, column, grid, false);
        };
        this.windowHeightCyclePresetsReverse = (cm, dm, window, column, grid) => {
            this.cycleHeight(window, column, grid, true);
        };
        this.windowHeightReset = (cm, dm, window, column, grid) => {
            column.resetWindowHeight(window);
        };
        this.columnsWidthEqualize = (cm, dm) => {
            this.fitVisibleColumns(dm, false);
        };
        this.columnsWidthFitVisibleProportional = (cm, dm) => {
            this.fitVisibleColumns(dm, true);
        };
        this.columnsSqueezeLeft = (cm, dm, window, focusedColumn, grid) => {
            const visibleRange = grid.desktop.getCurrentVisibleRange();
            if (!Range.contains(visibleRange, focusedColumn)) {
                return;
            }
            const currentVisibleColumns = Array.from(grid.getVisibleColumns(visibleRange));
            console.assert(currentVisibleColumns.includes(focusedColumn), "should at least contain the focused column");
            const targetColumn = grid.getLeftColumn(currentVisibleColumns[0]);
            if (targetColumn === null) {
                return;
            }
            const wantedVisibleColumns = [targetColumn, ...currentVisibleColumns];
            while (true) {
                const success = this.squeezeColumns(wantedVisibleColumns);
                if (success) {
                    break;
                }
                const removedColumn = wantedVisibleColumns.pop();
                if (removedColumn === focusedColumn) {
                    break; // don't scroll past the currently focused column
                }
            }
        };
        this.columnsSqueezeRight = (cm, dm, window, focusedColumn, grid) => {
            const visibleRange = grid.desktop.getCurrentVisibleRange();
            if (!Range.contains(visibleRange, focusedColumn)) {
                return;
            }
            const currentVisibleColumns = Array.from(grid.getVisibleColumns(visibleRange));
            console.assert(currentVisibleColumns.includes(focusedColumn), "should at least contain the focused column");
            const targetColumn = grid.getRightColumn(currentVisibleColumns[currentVisibleColumns.length - 1]);
            if (targetColumn === null) {
                return;
            }
            const wantedVisibleColumns = [...currentVisibleColumns, targetColumn];
            while (true) {
                const success = this.squeezeColumns(wantedVisibleColumns);
                if (success) {
                    break;
                }
                const removedColumn = wantedVisibleColumns.shift();
                if (removedColumn === focusedColumn) {
                    break; // don't scroll past the currently focused column
                }
            }
        };
        this.squeezeColumns = (columns) => {
            const firstColumn = columns[0];
            const lastColumn = columns[columns.length - 1];
            const grid = firstColumn.grid;
            const desktop = grid.desktop;
            const availableSpace = desktop.tilingArea.width;
            const gapsWidth = grid.config.gapsInnerHorizontal * (columns.length - 1);
            const columnConstraints = columns.map(column => ({ min: column.getMinWidth(), max: column.getWidth() }));
            const minTotalWidth = gapsWidth + columnConstraints.reduce((acc, constraint) => acc + constraint.min, 0);
            if (minTotalWidth > availableSpace) {
                // there's nothing we can do
                return false;
            }
            const widths = fillSpace(availableSpace - gapsWidth, columnConstraints);
            columns.forEach((column, index) => column.setWidth(widths[index], true));
            desktop.scrollCenterRange(Range.fromRanges(firstColumn, lastColumn));
            return true;
        };
        this.gridScrollLeft = (cm, dm) => {
            this.gridScroll(dm, -this.config.manualScrollStep);
        };
        this.gridScrollRight = (cm, dm) => {
            this.gridScroll(dm, this.config.manualScrollStep);
        };
        this.gridScroll = (desktopManager, amount) => {
            const desktop = desktopManager.getCurrentDesktop();
            if (desktop !== undefined) {
                desktop.adjustScroll(amount, false);
            }
        };
        this.gridScrollStart = (cm, dm) => {
            const desktop = dm.getCurrentDesktop();
            if (desktop === undefined) {
                return;
            }
            const grid = desktop.grid;
            const firstColumn = grid.getFirstColumn();
            if (firstColumn === null) {
                return;
            }
            grid.desktop.scrollToColumn(firstColumn, false);
        };
        this.gridScrollEnd = (cm, dm) => {
            const desktop = dm.getCurrentDesktop();
            if (desktop === undefined) {
                return;
            }
            const grid = desktop.grid;
            const lastColumn = grid.getLastColumn();
            if (lastColumn === null) {
                return;
            }
            grid.desktop.scrollToColumn(lastColumn, false);
        };
        this.floatingCenter = (cm, active) => {
            cm.centerFloatingClient(active);
        };
        this.gridScrollFocused = (cm, dm, window, column, grid) => {
            grid.desktop.scrollCenterColumn(column);
        };
        this.centerVisibleColumns = (cm, dm, window, column, grid) => {
            const desktop = grid.desktop;
            if (desktop.isCenteringFocusedColumn()) {
                return;
            }
            const visibleRange = desktop.getCurrentVisibleRange();
            const visible = Array.from(grid.getVisibleColumns(visibleRange));
            if (!visible.includes(column)) {
                return;
            }
            desktop.scrollCenterRange(Range.fromRanges(visible[0], visible[visible.length - 1]));
        };
        this.gridScrollLeftColumn = (cm, dm) => {
            const desktop = dm.getCurrentDesktop();
            if (desktop === undefined) {
                return;
            }
            const grid = desktop.grid;
            const column = grid.getLeftmostVisibleColumn(grid.desktop.getCurrentVisibleRange());
            if (column === null) {
                return;
            }
            const leftColumn = grid.getLeftColumn(column);
            if (leftColumn === null) {
                return;
            }
            grid.desktop.scrollToColumn(leftColumn, false);
        };
        this.gridScrollRightColumn = (cm, dm) => {
            const desktop = dm.getCurrentDesktop();
            if (desktop === undefined) {
                return;
            }
            const grid = desktop.grid;
            const column = grid.getRightmostVisibleColumn(grid.desktop.getCurrentVisibleRange());
            if (column === null) {
                return;
            }
            const rightColumn = grid.getRightColumn(column);
            if (rightColumn === null) {
                return;
            }
            grid.desktop.scrollToColumn(rightColumn, false);
        };
        this.screenSwitch = (cm, dm) => {
            dm.gatherOnOutput(dm.getActiveOutputName());
        };
        // niri's focus-monitor-*
        this.focusMonitor = (direction, cm, dm) => {
            const output = this.getMonitor(dm, direction);
            if (output === null) {
                return;
            }
            const window = dm.getDesktopInCurrentActivity(currentDesktopOn(output), output.name)?.grid.getLastFocusedWindow() ?? null;
            if (window !== null) {
                if (Workspace.activeWindow === window.client.kwinClient) {
                    // the window is active already, so only the pointer can bring the active output back
                    dm.setForcedOutput(null);
                    const frame = window.client.kwinClient.frameGeometry;
                    warpPointerTo(Math.round(frame.x + frame.width / 2), Math.round(frame.y + frame.height / 2));
                }
                else {
                    window.focus();
                }
                return;
            }
            const floating = cm.getTopFloatingOnOutput(output);
            if (floating !== null) {
                activateWindow(floating, "focus-monitor");
                return;
            }
            dm.setForcedOutput(output.name);
            cancelCursorWarp(); // else the pending warp to the active window undoes this one
            const area = Workspace.clientArea(7 /* ClientAreaOption.ScreenArea */, output, currentDesktopOn(output));
            warpPointerTo(Math.round(area.x + area.width / 2), Math.round(area.y + area.height / 2));
        };
        // niri's move-column-to-monitor-*
        this.columnMoveToMonitor = (direction, cm, dm, window, column, oldGrid) => {
            const output = this.getMonitor(dm, direction, oldGrid.desktop.outputName);
            if (output === null) {
                return;
            }
            const newGrid = dm.getDesktopInCurrentActivity(currentDesktopOn(output), output.name)?.grid;
            if (newGrid === undefined || newGrid === oldGrid) {
                return;
            }
            const wasFocused = window.isFocused();
            column.homeOutput = undefined;
            holdCursorWarp(() => {
                column.moveToGrid(newGrid, newGrid.getLastFocusedColumn() ?? newGrid.getLastColumn());
                if (wasFocused) {
                    window.focus();
                }
            });
        };
        this.windowMoveToMonitor = (direction, cm, dm, window, column, oldGrid) => {
            if (column.getWindowCount() === 1) {
                this.columnMoveToMonitor(direction, cm, dm, window, column, oldGrid);
                return;
            }
            const output = this.getMonitor(dm, direction, oldGrid.desktop.outputName);
            if (output === null) {
                return;
            }
            const newGrid = dm.getDesktopInCurrentActivity(currentDesktopOn(output), output.name)?.grid;
            if (newGrid === undefined || newGrid === oldGrid) {
                return;
            }
            const wasFocused = window.isFocused();
            const fromArea = oldGrid.desktop.tilingArea;
            const newColumn = new Column(newGrid, newGrid.getLastFocusedColumn() ?? newGrid.getLastColumn());
            const fromWidth = column.getRegularWidth();
            const fixed = column.fixedWidth;
            holdCursorWarp(() => {
                window.moveToColumn(newColumn, true, wasFocused ? 1 /* FocusPassing.Type.Immediate */ : 0 /* FocusPassing.Type.None */);
                newColumn.refitToArea(fromArea.width, fromWidth, fixed, fromArea.height);
                if (wasFocused) {
                    window.focus();
                }
            });
        };
        this.floatingMoveToMonitor = (direction, cm, dm, active) => {
            const output = this.getMonitor(dm, direction, active.output?.name);
            if (output !== null) {
                cm.moveFloatingToOutput(active, output);
            }
        };
        this.focus = (columnIndex, cm, dm) => {
            const desktop = dm.getCurrentDesktop();
            if (desktop === undefined) {
                return;
            }
            const grid = desktop.grid;
            const targetColumn = grid.getColumnAtIndex(columnIndex) ?? grid.getLastColumn();
            if (targetColumn === null) {
                return;
            }
            targetColumn.getWindowToFocus().focus();
        };
        this.windowMoveToColumn = (columnIndex, cm, dm, window, column, grid) => {
            const targetColumn = grid.getColumnAtIndex(columnIndex) ?? grid.getLastColumn();
            if (targetColumn === null) {
                return;
            }
            window.moveToColumn(targetColumn, true, 0 /* FocusPassing.Type.None */);
            grid.desktop.autoAdjustScroll();
        };
        this.columnMoveToColumn = (columnIndex, cm, dm, window, column, grid) => {
            const targetColumn = grid.getColumnAtIndex(columnIndex) ?? grid.getLastColumn();
            if (targetColumn === null || targetColumn === column) {
                return;
            }
            if (targetColumn.isToTheRightOf(column)) {
                grid.moveColumn(column, targetColumn);
            }
            else {
                grid.moveColumn(column, grid.getLeftColumn(targetColumn));
            }
        };
        // like niri, the column goes to the right of the target's active column; `follow` false is focus=false
        this.columnMoveToDesktop = (desktopIndex, cm, dm, window, column, oldGrid, follow = true) => {
            desktopIndex = this.config.clampDesktopIndex(desktopIndex);
            const newGrid = this.getOtherGrid(desktopIndex, dm, oldGrid);
            if (newGrid === null) {
                return;
            }
            const wasFocused = window.isFocused();
            column.moveToGrid(newGrid, newGrid.getLastFocusedColumn() ?? newGrid.getLastColumn());
            if (wasFocused && follow) {
                gotoDesktop(newGrid.desktop.kwinDesktop, "move-window-follow", dm.getOutputByName(newGrid.desktop.outputName));
                window.focus();
            }
        };
        this.windowMoveToDesktop = (desktopIndex, cm, dm, window, column, oldGrid, follow = true) => {
            desktopIndex = this.config.clampDesktopIndex(desktopIndex);
            if (column.getWindowCount() === 1) {
                this.columnMoveToDesktop(desktopIndex, cm, dm, window, column, oldGrid, follow);
                return;
            }
            const newGrid = this.getOtherGrid(desktopIndex, dm, oldGrid);
            if (newGrid === null) {
                return;
            }
            const wasFocused = window.isFocused();
            const newColumn = new Column(newGrid, newGrid.getLastFocusedColumn() ?? newGrid.getLastColumn());
            window.moveToColumn(newColumn, true, wasFocused ? 1 /* FocusPassing.Type.Immediate */ : 0 /* FocusPassing.Type.None */);
            window.client.kwinClient.desktops = [newGrid.desktop.kwinDesktop];
            if (wasFocused && follow) {
                gotoDesktop(newGrid.desktop.kwinDesktop, "move-window-follow", dm.getOutputByName(newGrid.desktop.outputName));
                window.focus();
            }
        };
        // niri's move-column-to-new-workspace-below/above and the window variants
        this.columnMoveToNewDesktop = (below, follow, cm, dm, window, column, oldGrid) => {
            const target = this.config.emptyDesktopNextToCurrent(below);
            if (target !== null) {
                this.columnMoveToDesktop(target, cm, dm, window, column, oldGrid, follow);
                this.config.releaseNewDesktop();
            }
        };
        this.windowMoveToNewDesktop = (below, follow, cm, dm, window, column, oldGrid) => {
            const target = this.config.emptyDesktopNextToCurrent(below);
            if (target !== null) {
                this.windowMoveToDesktop(target, cm, dm, window, column, oldGrid, follow);
                this.config.releaseNewDesktop();
            }
        };
        this.windowMoveToNextDesktop = (cm, dm, window, column, oldGrid, follow = true) => {
            const target = this.adjacentDesktopIndex(oldGrid, 1);
            if (target !== null) {
                this.windowMoveToDesktop(target, cm, dm, window, column, oldGrid, follow);
            }
        };
        this.windowMoveToPreviousDesktop = (cm, dm, window, column, oldGrid, follow = true) => {
            const target = this.adjacentDesktopIndex(oldGrid, -1);
            if (target !== null) {
                this.windowMoveToDesktop(target, cm, dm, window, column, oldGrid, follow);
            }
        };
        this.columnMoveToNextDesktop = (cm, dm, window, column, oldGrid, follow = true) => {
            const target = this.adjacentDesktopIndex(oldGrid, 1);
            if (target !== null) {
                this.columnMoveToDesktop(target, cm, dm, window, column, oldGrid, follow);
            }
        };
        this.columnMoveToPreviousDesktop = (cm, dm, window, column, oldGrid, follow = true) => {
            const target = this.adjacentDesktopIndex(oldGrid, -1);
            if (target !== null) {
                this.columnMoveToDesktop(target, cm, dm, window, column, oldGrid, follow);
            }
        };
        // niri moves a floating window to the other workspace as it does a column: it stays floating where it is;
        // `follow` false is focus=false
        this.floatingMoveToDesktop = (desktopIndex, follow, cm, active, dm) => {
            const target = Workspace.desktops[this.config.clampDesktopIndex(desktopIndex)];
            if (target === undefined || (active.desktops.length === 1 && active.desktops[0] === target)) {
                return;
            }
            const wasFocused = Workspace.activeWindow === active;
            const output = active.output;
            const oldDesktop = Clients.getKwinDesktopApprox(active);
            active.desktops = [target];
            if (!wasFocused) {
                return;
            }
            if (follow) {
                gotoDesktop(target, "move-window-follow", output);
                activateWindow(active, "move-window-follow");
            }
            else if (oldDesktop === currentDesktopOn(output)) {
                dm.getCurrentDesktop()?.grid.getLastFocusedWindow()?.focus();
            }
        };
        this.floatingMoveToAdjacentDesktop = (step, follow, cm, active, dm) => {
            const index = Workspace.desktops.indexOf(Clients.getKwinDesktopApprox(active));
            const target = index + step;
            if (index >= 0 && target >= 0 && target < Workspace.desktops.length) {
                this.floatingMoveToDesktop(target, follow, cm, active, dm);
            }
        };
        this.floatingMoveToNewDesktop = (below, follow, cm, active, dm) => {
            const target = this.config.emptyDesktopNextToCurrent(below);
            if (target !== null) {
                this.floatingMoveToDesktop(target, follow, cm, active, dm);
                this.config.releaseNewDesktop();
            }
        };
        this.tailMoveToDesktop = (desktopIndex, cm, dm, window, column, oldGrid) => {
            desktopIndex = this.config.clampDesktopIndex(desktopIndex);
            const kwinDesktop = Workspace.desktops[desktopIndex];
            if (kwinDesktop === undefined) {
                return;
            }
            const newDesktop = dm.getDesktopInCurrentActivity(kwinDesktop, oldGrid.desktop.outputName);
            if (newDesktop === undefined) {
                return;
            }
            const newGrid = newDesktop.grid;
            if (newGrid === null || newGrid === oldGrid) {
                return;
            }
            oldGrid.evacuateTail(newGrid, column);
        };
        this.tailMoveToNextDesktop = (cm, dm, window, column, oldGrid) => {
            const currentDesktopIndex = Workspace.desktops.indexOf(oldGrid.desktop.kwinDesktop);
            if (currentDesktopIndex < 0) {
                return;
            }
            const targetDesktopIndex = currentDesktopIndex + 1;
            if (targetDesktopIndex >= Workspace.desktops.length) {
                return;
            }
            this.tailMoveToDesktop(targetDesktopIndex, cm, dm, window, column, oldGrid);
        };
        this.tailMoveToPreviousDesktop = (cm, dm, window, column, oldGrid) => {
            const currentDesktopIndex = Workspace.desktops.indexOf(oldGrid.desktop.kwinDesktop);
            const targetDesktopIndex = currentDesktopIndex - 1;
            if (targetDesktopIndex < 0) {
                return;
            }
            this.tailMoveToDesktop(targetDesktopIndex, cm, dm, window, column, oldGrid);
        };
    }
    static switchDesktop(step, dm) {
        const output = dm.getFocusedOutput();
        const target = Workspace.desktops[Workspace.desktops.indexOf(currentDesktopOn(output)) + step];
        if (target !== undefined) {
            gotoDesktop(target, "switch-desktop", output);
        }
    }
    swapWindow(window, column, grid, target, left, focus) {
        if (target === null) {
            return;
        }
        if (column.getWindowCount() === 1 && target.getWindowCount() === 1) {
            if (left) {
                grid.moveColumnLeft(column);
            }
            else {
                grid.moveColumnRight(column);
            }
            if (!focus) {
                this.focusColumn(target, grid);
            }
            return;
        }
        const other = target.getWindowToFocus();
        const windowAbove = column.getAboveWindow(window);
        const otherAbove = target.getAboveWindow(other);
        const width = column.getRegularWidth();
        if (column.getWindowCount() === 1) {
            other.moveToColumn(column, true, 0 /* FocusPassing.Type.None */, window);
            column.setWidth(width, false);
            window.moveToColumn(target, false, 0 /* FocusPassing.Type.None */, otherAbove);
        }
        else {
            window.moveToColumn(target, false, 0 /* FocusPassing.Type.None */, otherAbove);
            other.moveToColumn(column, false, 0 /* FocusPassing.Type.None */, windowAbove);
        }
        column.setFocusTaker(other);
        target.setFocusTaker(window);
        (focus ? window : other).focus();
        grid.desktop.autoAdjustScroll();
    }
    focusColumn(column, grid) {
        column.getWindowToFocus().focus();
        grid.desktop.autoAdjustScroll();
    }
    // niri: a preset width or height switch takes a window maximized to the edges back to the column's own size first; the
    // width it had while maximized is the starting point of the cycle
    leaveMaximized(window, column, grid, keepWidth = false) {
        if (!window.fillsWidth() && !window.fillsHeight() || (window.client.getMaximizedMode() ?? 0 /* MaximizedMode.Unmaximized */) === 0 /* MaximizedMode.Unmaximized */) {
            return;
        }
        const fullWidth = column.getWidth();
        window.client.setMaximize(false, false);
        window.presetHeightIndex = null;
        column.widthBeforeMaximize = undefined;
        if (!keepWidth && column.getWidth() !== fullWidth) {
            column.setWidth(fullWidth, true, false, true);
        }
    }
    // niri's switch-preset-window-height
    cycleHeight(window, column, grid, reverse) {
        this.leaveMaximized(window, column, grid, true);
        const presets = grid.desktop.profile.presetHeights.getOrdered(grid.desktop.tilingArea.height);
        const len = presets.length;
        if (len === 0) {
            return;
        }
        let index;
        if (window.presetHeightIndex !== null && window.presetHeightIndex < len) {
            index = (window.presetHeightIndex + (reverse ? len - 1 : 1)) % len;
        }
        else {
            const current = window.height;
            if (reverse) {
                index = len - 1;
                for (let i = len - 1; i >= 0; i--) {
                    if (presets[i] + 1 < current) {
                        index = i;
                        break;
                    }
                }
            }
            else {
                index = 0;
                for (let i = 0; i < len; i++) {
                    if (current + 1 < presets[i]) {
                        index = i;
                        break;
                    }
                }
            }
        }
        column.setFixedHeight(window, presets[index], index);
    }
    fitVisibleColumns(dm, proportional) {
        const desktop = dm.getCurrentDesktop();
        if (desktop === undefined) {
            return;
        }
        const visibleRange = desktop.getCurrentVisibleRange();
        const visibleColumns = Array.from(desktop.grid.getVisibleColumns(visibleRange));
        if (visibleColumns.length === 0) {
            return;
        }
        const availableSpace = desktop.tilingArea.width;
        const gapsWidth = desktop.grid.config.gapsInnerHorizontal * (visibleColumns.length - 1);
        const widths = proportional ?
            fitProportional(availableSpace - gapsWidth, visibleColumns.map(column => ({ width: column.getWidth(), min: column.getMinWidth(), max: column.getMaxWidth() }))) :
            fillSpace(availableSpace - gapsWidth, visibleColumns.map(column => ({ min: column.getMinWidth(), max: column.getMaxWidth() })));
        visibleColumns.forEach((column, index) => column.setWidth(widths[index], true));
        desktop.scrollCenterRange(Range.fromRanges(visibleColumns[0], visibleColumns[visibleColumns.length - 1]));
    }
    // `fromName`: the monitor to count from; the move actions pass the window's own monitor, as niri does
    getMonitor(dm, direction, fromName) {
        const from = fromName ?? dm.getActiveOutputName();
        switch (direction) {
            case "left": return dm.getOutputInDirection(from, -1, 0);
            case "right": return dm.getOutputInDirection(from, 1, 0);
            case "up": return dm.getOutputInDirection(from, 0, -1);
            case "down": return dm.getOutputInDirection(from, 0, 1);
            case "next": return dm.getAdjacentOutput(from, 1);
            case "previous": return dm.getAdjacentOutput(from, -1);
        }
    }
    getOtherGrid(desktopIndex, dm, oldGrid) {
        const kwinDesktop = Workspace.desktops[desktopIndex];
        if (kwinDesktop === undefined) {
            return null;
        }
        const newDesktop = dm.getDesktopInCurrentActivity(kwinDesktop, oldGrid.desktop.outputName);
        if (newDesktop === undefined) {
            return null;
        }
        const newGrid = newDesktop.grid;
        return newGrid === null || newGrid === oldGrid ? null : newGrid;
    }
    adjacentDesktopIndex(oldGrid, step) {
        const index = Workspace.desktops.indexOf(oldGrid.desktop.kwinDesktop);
        const target = index + step;
        return index < 0 || target < 0 || target >= Workspace.desktops.length ? null : target;
    }
}
// descriptions are shown in Plasma's Shortcuts page and make Kiri's settings pages: "Group: what it does"; the `name`
// must never change
function getKeyBindings(world, actions) {
    return [
        {
            name: "window-toggle-floating",
            description: "Window: toggle floating",
            defaultKeys: ["Meta+V"],
            action: () => world.do(actions.windowToggleFloating),
        },
        {
            name: "gesture-hint-consume-left",
            description: "Kiri internal: insert hint of a gesture (consume left, don't bind)",
            action: () => world.gestureHintPreview("consume-left"),
        },
        {
            name: "gesture-hint-consume-right",
            description: "Kiri internal: insert hint of a gesture (consume right, don't bind)",
            action: () => world.gestureHintPreview("consume-right"),
        },
        {
            name: "gesture-hint-move-up",
            description: "Kiri internal: insert hint of a gesture (move up, don't bind)",
            action: () => world.gestureHintPreview("move-up"),
        },
        {
            name: "gesture-hint-move-down",
            description: "Kiri internal: insert hint of a gesture (move down, don't bind)",
            action: () => world.gestureHintPreview("move-down"),
        },
        {
            name: "gesture-hint-clear",
            description: "Kiri internal: insert hint of a gesture (clear, don't bind)",
            action: () => world.gestureHintPreview("clear"),
        },
        {
            name: "window-drag-toggle-floating",
            description: "Kiri internal: toggle floating while dragging (don't bind)",
            action: () => world.toggleDragFloating(),
        },
        {
            name: "focus-output-at-pointer",
            description: "Kiri internal: a click on an output focuses it (don't bind)",
            action: () => world.focusOutputAtPointer(),
        },
        {
            name: "view-scroll-pointer",
            description: "Kiri internal: pointer drag of the view (don't bind)",
            action: () => world.startPointerViewScroll(),
        },
        {
            name: "window-switch-focus-floating-tiling",
            description: "Focus: switch between floating and tiled",
            defaultKeys: ["Meta+Shift+V"],
            action: () => world.do(actions.switchFocusFloatingTiling),
        },
        {
            name: "focus-left",
            description: "Focus: column left",
            defaultKeys: ["Meta+H", "Meta+Left"],
            action: () => world.doFocusInDirection(actions.focusLeft, -1, 0),
        },
        {
            name: "focus-right",
            description: "Focus: column right",
            defaultKeys: ["Meta+L", "Meta+Right"],
            action: () => world.doFocusInDirection(actions.focusRight, 1, 0),
        },
        {
            name: "focus-up",
            description: "Focus: window up",
            defaultKeys: ["Meta+K", "Meta+Up"],
            action: () => world.doFocusInDirection(actions.focusUp, 0, -1),
        },
        {
            name: "focus-down",
            description: "Focus: window down",
            defaultKeys: ["Meta+J", "Meta+Down"],
            action: () => world.doFocusInDirection(actions.focusDown, 0, 1),
        },
        {
            name: "focus-next",
            description: "Focus: next window",
            action: () => world.doFocusLayered(actions.focusNext, () => { }),
        },
        {
            name: "focus-previous",
            description: "Focus: previous window",
            action: () => world.doFocusLayered(actions.focusPrevious, () => { }),
        },
        {
            name: "focus-start",
            description: "Focus: first column",
            defaultKeys: ["Meta+Home"],
            action: () => world.doFocusLayered(actions.focusStart, (cm, a) => cm.focusFloatingExtreme(a, "left")),
        },
        {
            name: "focus-end",
            description: "Focus: last column",
            defaultKeys: ["Meta+End"],
            action: () => world.doFocusLayered(actions.focusEnd, (cm, a) => cm.focusFloatingExtreme(a, "right")),
        },
        {
            name: "focus-column-right-or-first",
            description: "Focus: column right or first",
            action: () => world.doFocusLayered(actions.focusColumnRightOrFirst, (cm, a) => cm.focusFloatingDirectional(a, 1, 0) || cm.focusFloatingExtreme(a, "left")),
        },
        {
            name: "focus-column-left-or-last",
            description: "Focus: column left or last",
            action: () => world.doFocusLayered(actions.focusColumnLeftOrLast, (cm, a) => cm.focusFloatingDirectional(a, -1, 0) || cm.focusFloatingExtreme(a, "right")),
        },
        {
            name: "focus-window-down-or-column-left",
            description: "Focus: window down or column left",
            action: () => world.doFocusLayered(actions.focusWindowDownOrColumnLeft, (cm, a) => cm.focusFloatingDirectional(a, 0, 1)),
        },
        {
            name: "focus-window-down-or-column-right",
            description: "Focus: window down or column right",
            action: () => world.doFocusLayered(actions.focusWindowDownOrColumnRight, (cm, a) => cm.focusFloatingDirectional(a, 0, 1)),
        },
        {
            name: "focus-window-up-or-column-left",
            description: "Focus: window up or column left",
            action: () => world.doFocusLayered(actions.focusWindowUpOrColumnLeft, (cm, a) => cm.focusFloatingDirectional(a, 0, -1)),
        },
        {
            name: "focus-window-up-or-column-right",
            description: "Focus: window up or column right",
            action: () => world.doFocusLayered(actions.focusWindowUpOrColumnRight, (cm, a) => cm.focusFloatingDirectional(a, 0, -1)),
        },
        {
            name: "focus-window-top",
            description: "Focus: top window",
            action: () => world.doFocusLayered(actions.focusWindowTop, (cm, a) => cm.focusFloatingExtreme(a, "top")),
        },
        {
            name: "focus-window-bottom",
            description: "Focus: bottom window",
            action: () => world.doFocusLayered(actions.focusWindowBottom, (cm, a) => cm.focusFloatingExtreme(a, "bottom")),
        },
        {
            name: "focus-window-down-or-top",
            description: "Focus: window down or top",
            action: () => world.doFocusLayered(actions.focusWindowDownOrTop, (cm, a) => cm.focusFloatingDirectional(a, 0, 1) || cm.focusFloatingExtreme(a, "top")),
        },
        {
            name: "focus-window-up-or-bottom",
            description: "Focus: window up or bottom",
            action: () => world.doFocusLayered(actions.focusWindowUpOrBottom, (cm, a) => cm.focusFloatingDirectional(a, 0, -1) || cm.focusFloatingExtreme(a, "bottom")),
        },
        {
            name: "focus-window-or-desktop-down",
            description: "Focus: window or desktop down",
            action: () => world.doIfTiledFocusedOrEnterGrid(actions.focusWindowOrDesktopDown, 1),
        },
        {
            name: "focus-window-or-desktop-up",
            description: "Focus: window or desktop up",
            action: () => world.doIfTiledFocusedOrEnterGrid(actions.focusWindowOrDesktopUp, -1),
        },
        {
            name: "focus-window-previous",
            description: "Focus: previous-used window",
            action: () => world.do(actions.focusWindowPrevious),
        },
        {
            name: "focus-window-previous-workspace",
            description: "Focus: previous-used window on this desktop",
            action: () => world.do((cm, dm) => actions.focusWindowPrevious(cm, dm, "workspace", false)),
        },
        {
            name: "focus-window-previous-output",
            description: "Focus: previous-used window on this screen",
            action: () => world.do((cm, dm) => actions.focusWindowPrevious(cm, dm, "output", false)),
        },
        {
            name: "focus-window-previous-app",
            description: "Focus: previous-used window of the same app",
            action: () => world.do((cm, dm) => actions.focusWindowPrevious(cm, dm, "all", true)),
        },
        {
            name: "focus-window-previous-workspace-app",
            description: "Focus: previous-used window of the same app on this desktop",
            action: () => world.do((cm, dm) => actions.focusWindowPrevious(cm, dm, "workspace", true)),
        },
        {
            name: "focus-window-previous-output-app",
            description: "Focus: previous-used window of the same app on this screen",
            action: () => world.do((cm, dm) => actions.focusWindowPrevious(cm, dm, "output", true)),
        },
        {
            name: "window-toggle-mark",
            description: "Window: toggle mark",
            action: () => world.do(actions.windowToggleMark),
        },
        {
            name: "window-focus-next-mark",
            description: "Focus: next marked window",
            action: () => world.do((cm, dm) => actions.focusMark(true, cm, dm)),
        },
        {
            name: "window-focus-previous-mark",
            description: "Focus: previous marked window",
            action: () => world.do((cm, dm) => actions.focusMark(false, cm, dm)),
        },
        {
            name: "focus-floating",
            description: "Focus: floating windows",
            action: () => world.do(actions.focusFloating),
        },
        {
            name: "focus-tiling",
            description: "Focus: tiled windows",
            action: () => world.do(actions.focusTiling),
        },
        {
            name: "window-move-left",
            description: "Move: window left",
            action: () => world.doIfTiledFocusedOrMoveFloating(actions.windowMoveLeft, -50, 0),
        },
        {
            name: "window-move-right",
            description: "Move: window right",
            action: () => world.doIfTiledFocusedOrMoveFloating(actions.windowMoveRight, 50, 0),
        },
        {
            name: "window-consume-or-expel-left",
            description: "Move: consume or expel window left",
            defaultKeys: ["Meta+["],
            action: () => world.doIfTiledFocused(actions.windowConsumeOrExpelLeft),
        },
        {
            name: "window-consume-or-expel-right",
            description: "Move: consume or expel window right",
            defaultKeys: ["Meta+]"],
            action: () => world.doIfTiledFocused(actions.windowConsumeOrExpelRight),
        },
        {
            name: "window-consume-into-column",
            description: "Move: consume window into column",
            defaultKeys: ["Meta+,"],
            action: () => world.doIfTiledFocused(actions.windowConsumeIntoColumn),
        },
        {
            name: "window-expel-from-column",
            description: "Move: expel window from column",
            defaultKeys: ["Meta+."],
            action: () => world.doIfTiledFocused(actions.windowExpelFromColumn),
        },
        {
            name: "window-move-up",
            description: "Move: window up",
            defaultKeys: ["Meta+Ctrl+K", "Meta+Ctrl+Up"],
            action: () => world.doIfTiledFocusedOrMoveFloating(actions.windowMoveUp, 0, -50),
        },
        {
            name: "window-move-down",
            description: "Move: window down",
            defaultKeys: ["Meta+Ctrl+J", "Meta+Ctrl+Down"],
            action: () => world.doIfTiledFocusedOrMoveFloating(actions.windowMoveDown, 0, 50),
        },
        {
            name: "window-move-up-no-focus",
            description: "Move: window up, keep the focus in place",
            action: () => world.doIfTiledFocusedOrMoveFloating(actions.windowMoveVerticalNoFocus.partial(true), 0, -50),
        },
        {
            name: "window-move-down-no-focus",
            description: "Move: window down, keep the focus in place",
            action: () => world.doIfTiledFocusedOrMoveFloating(actions.windowMoveVerticalNoFocus.partial(false), 0, 50),
        },
        {
            name: "window-move-down-or-to-desktop-down",
            description: "Move: window down or to desktop below",
            action: () => world.doIfTiledFocused(actions.windowMoveDownOrToDesktopDown),
        },
        {
            name: "window-move-up-or-to-desktop-up",
            description: "Move: window up or to desktop above",
            action: () => world.doIfTiledFocused(actions.windowMoveUpOrToDesktopUp),
        },
        {
            name: "window-swap-left",
            description: "Move: swap window left",
            action: () => world.doIfTiledFocused(actions.swapWindowLeft),
        },
        {
            name: "window-swap-right",
            description: "Move: swap window right",
            action: () => world.doIfTiledFocused(actions.swapWindowRight),
        },
        {
            name: "window-swap-left-no-focus",
            description: "Move: swap window left, keep the focus in place",
            action: () => world.doIfTiledFocused((cm, dm, window, column, grid) => actions.swapWindowLeft(cm, dm, window, column, grid, false)),
        },
        {
            name: "window-swap-right-no-focus",
            description: "Move: swap window right, keep the focus in place",
            action: () => world.doIfTiledFocused((cm, dm, window, column, grid) => actions.swapWindowRight(cm, dm, window, column, grid, false)),
        },
        {
            name: "window-move-to-floating",
            description: "Window: move to floating layer",
            action: () => world.do(actions.windowMoveToFloating),
        },
        {
            name: "window-move-to-tiling",
            description: "Window: move to tiled layer",
            action: () => world.do(actions.windowMoveToTiling),
        },
        {
            name: "column-display-normal",
            description: "Column: display normal",
            action: () => world.doIfTiledFocused(actions.columnDisplayNormal),
        },
        {
            name: "column-display-tabbed",
            description: "Column: display tabbed",
            action: () => world.doIfTiledFocused(actions.columnDisplayTabbed),
        },
        {
            name: "column-center-visible",
            description: "Scroll: center visible columns",
            defaultKeys: ["Meta+Ctrl+C"],
            action: () => world.doIfTiledFocused(actions.centerVisibleColumns),
        },
        {
            name: "window-height-increase",
            description: "Height: increase",
            defaultKeys: ["Meta+Shift+="],
            action: () => world.doIfTiledFocusedOrFloating(actions.windowHeightStep.partial(actions.config.windowHeightStep), actions.floatingSizeStep.partial(false, actions.config.windowHeightStep)),
        },
        {
            name: "window-height-decrease",
            description: "Height: decrease",
            defaultKeys: ["Meta+Shift+-"],
            action: () => world.doIfTiledFocusedOrFloating(actions.windowHeightStep.partial(-actions.config.windowHeightStep), actions.floatingSizeStep.partial(false, -actions.config.windowHeightStep)),
        },
        {
            name: "desktop-previous-used",
            description: "Desktop: go to last used",
            action: () => switchToPreviousDesktop(world),
        },
        {
            name: "window-move-next",
            description: "Move: window to next position",
            action: () => world.doIfTiledFocused(actions.windowMoveNext),
        },
        {
            name: "window-move-previous",
            description: "Move: window to previous position",
            action: () => world.doIfTiledFocused(actions.windowMovePrevious),
        },
        {
            name: "window-move-start",
            description: "Move: window to start",
            action: () => world.doIfTiledFocused(actions.windowMoveStart),
        },
        {
            name: "window-move-end",
            description: "Move: window to end",
            action: () => world.doIfTiledFocused(actions.windowMoveEnd),
        },
        {
            name: "window-height-increase-up",
            description: "Height: increase upwards",
            action: () => world.doIfTiledFocused(actions.windowHeightIncreaseUp),
        },
        {
            name: "window-height-increase-down",
            description: "Height: increase downwards",
            action: () => world.doIfTiledFocused(actions.windowHeightIncreaseDown),
        },
        {
            name: "column-toggle-tabbed",
            description: "Column: toggle tabbed",
            defaultKeys: ["Meta+W"],
            action: () => world.doIfTiledFocused(actions.columnToggleTabbed),
        },
        {
            name: "column-toggle-pin-start",
            description: "Column: pin to the left edge",
            action: () => world.doIfTiledFocused(actions.columnTogglePinStart),
        },
        {
            name: "column-toggle-pin-end",
            description: "Column: pin to the right edge",
            action: () => world.doIfTiledFocused(actions.columnTogglePinEnd),
        },
        {
            name: "column-move-left",
            description: "Move: column left",
            defaultKeys: ["Meta+Ctrl+H", "Meta+Ctrl+Left"],
            action: () => world.doIfTiledFocusedOrMoveFloating(actions.columnMoveLeft, -50, 0),
        },
        {
            name: "column-move-right",
            description: "Move: column right",
            defaultKeys: ["Meta+Ctrl+L", "Meta+Ctrl+Right"],
            action: () => world.doIfTiledFocusedOrMoveFloating(actions.columnMoveRight, 50, 0),
        },
        {
            name: "column-move-start",
            description: "Move: column to start",
            defaultKeys: ["Meta+Ctrl+Home"],
            action: () => world.doIfTiledFocused(actions.columnMoveStart),
        },
        {
            name: "column-move-end",
            description: "Move: column to end",
            defaultKeys: ["Meta+Ctrl+End"],
            action: () => world.doIfTiledFocused(actions.columnMoveEnd),
        },
        {
            name: "column-move-left-no-focus",
            description: "Move: column left, keep the focus in place",
            action: () => world.doIfTiledFocusedOrMoveFloating(actions.columnMoveNoFocus.partial("left"), -50, 0),
        },
        {
            name: "column-move-right-no-focus",
            description: "Move: column right, keep the focus in place",
            action: () => world.doIfTiledFocusedOrMoveFloating(actions.columnMoveNoFocus.partial("right"), 50, 0),
        },
        {
            name: "column-move-start-no-focus",
            description: "Move: column to start, keep the focus in place",
            action: () => world.doIfTiledFocused(actions.columnMoveNoFocus.partial("start")),
        },
        {
            name: "column-move-end-no-focus",
            description: "Move: column to end, keep the focus in place",
            action: () => world.doIfTiledFocused(actions.columnMoveNoFocus.partial("end")),
        },
        {
            name: "column-move-to-next-desktop",
            description: "Desktop: move column to next",
            defaultKeys: ["Meta+Ctrl+PgDown", "Meta+Ctrl+U"],
            action: () => world.doIfTiledFocusedOrFloating(actions.columnMoveToNextDesktop, actions.floatingMoveToAdjacentDesktop.partial(1, true)),
        },
        {
            name: "column-move-to-previous-desktop",
            description: "Desktop: move column to previous",
            defaultKeys: ["Meta+Ctrl+PgUp", "Meta+Ctrl+I"],
            action: () => world.doIfTiledFocusedOrFloating(actions.columnMoveToPreviousDesktop, actions.floatingMoveToAdjacentDesktop.partial(-1, true)),
        },
        {
            name: "column-move-to-next-desktop-no-focus",
            description: "Desktop: move column to next, stay on this one",
            action: () => world.doIfTiledFocusedOrFloating((cm, dm, window, column, grid) => actions.columnMoveToNextDesktop(cm, dm, window, column, grid, false), actions.floatingMoveToAdjacentDesktop.partial(1, false)),
        },
        {
            name: "column-move-to-previous-desktop-no-focus",
            description: "Desktop: move column to previous, stay on this one",
            action: () => world.doIfTiledFocusedOrFloating((cm, dm, window, column, grid) => actions.columnMoveToPreviousDesktop(cm, dm, window, column, grid, false), actions.floatingMoveToAdjacentDesktop.partial(-1, false)),
        },
        {
            name: "window-move-to-next-desktop",
            description: "Desktop: move window to next",
            defaultKeys: [],
            action: () => world.doIfTiledFocusedOrFloating(actions.windowMoveToNextDesktop, actions.floatingMoveToAdjacentDesktop.partial(1, true)),
        },
        {
            name: "window-move-to-previous-desktop",
            description: "Desktop: move window to previous",
            defaultKeys: [],
            action: () => world.doIfTiledFocusedOrFloating(actions.windowMoveToPreviousDesktop, actions.floatingMoveToAdjacentDesktop.partial(-1, true)),
        },
        {
            name: "window-move-to-next-desktop-no-focus",
            description: "Desktop: move window to next, stay on this one",
            action: () => world.doIfTiledFocusedOrFloating((cm, dm, window, column, grid) => actions.windowMoveToNextDesktop(cm, dm, window, column, grid, false), actions.floatingMoveToAdjacentDesktop.partial(1, false)),
        },
        {
            name: "window-move-to-previous-desktop-no-focus",
            description: "Desktop: move window to previous, stay on this one",
            action: () => world.doIfTiledFocusedOrFloating((cm, dm, window, column, grid) => actions.windowMoveToPreviousDesktop(cm, dm, window, column, grid, false), actions.floatingMoveToAdjacentDesktop.partial(-1, false)),
        },
        {
            name: "column-width-increase",
            description: "Width: increase",
            defaultKeys: ["Meta+="],
            action: () => world.doIfTiledFocusedOrFloating(actions.columnWidthStep.partial(actions.config.columnWidthStep), actions.floatingSizeStep.partial(true, actions.config.columnWidthStep)),
        },
        {
            name: "column-width-decrease",
            description: "Width: decrease",
            defaultKeys: ["Meta+-"],
            action: () => world.doIfTiledFocusedOrFloating(actions.columnWidthStep.partial(-actions.config.columnWidthStep), actions.floatingSizeStep.partial(true, -actions.config.columnWidthStep)),
        },
        {
            name: "column-width-fit-increase",
            description: "Width: increase to fit visible columns",
            action: () => world.doIfTiledFocused(actions.columnWidthIncrease),
        },
        {
            name: "column-width-fit-decrease",
            description: "Width: decrease to fit visible columns",
            action: () => world.doIfTiledFocused(actions.columnWidthDecrease),
        },
        {
            name: "column-width-maximize",
            description: "Width: toggle maximized",
            defaultKeys: ["Meta+F"],
            action: () => world.doIfTiledFocused(actions.columnWidthMaximize),
        },
        {
            name: "window-tile-left",
            description: "Window: tile to the left half",
            action: () => { world.do(actions.windowTileEnter); world.doIfTiledFocused((cm, dm, window, column, grid) => actions.windowTile("left", cm, dm, window, column, grid)); },
        },
        {
            name: "window-tile-right",
            description: "Window: tile to the right half",
            action: () => { world.do(actions.windowTileEnter); world.doIfTiledFocused((cm, dm, window, column, grid) => actions.windowTile("right", cm, dm, window, column, grid)); },
        },
        {
            name: "window-tile-up",
            description: "Window: tile to the full width",
            action: () => { world.do(actions.windowTileEnter); world.doIfTiledFocused((cm, dm, window, column, grid) => actions.windowTile("up", cm, dm, window, column, grid)); },
        },
        {
            name: "window-tile-down",
            description: "Window: untile",
            action: () => { world.do(actions.windowTileEnter); world.doIfTiledFocused((cm, dm, window, column, grid) => actions.windowTile("down", cm, dm, window, column, grid)); },
        },
        {
            name: "window-maximize-to-edges",
            description: "Window: toggle maximized to edges",
            defaultKeys: ["Meta+M"],
            action: () => world.doIfTiledFocused(actions.windowMaximizeToEdges),
        },
        {
            name: "column-width-minimize",
            description: "Width: minimize",
            action: () => world.doIfTiledFocused(actions.columnWidthMinimize),
        },
        {
            name: "cycle-preset-widths",
            description: "Width: next preset",
            defaultKeys: ["Meta+R"],
            action: () => world.doIfTiledFocusedOrFloating(actions.cyclePresetWidths, actions.floatingSizePreset.partial(true, true)),
        },
        {
            name: "cycle-preset-widths-reverse",
            description: "Width: previous preset",
            defaultKeys: ["Meta+Shift+R"],
            action: () => world.doIfTiledFocusedOrFloating(actions.cyclePresetWidthsReverse, actions.floatingSizePreset.partial(true, false)),
        },
        {
            name: "column-width-expand",
            description: "Width: expand to available space",
            defaultKeys: ["Meta+Ctrl+F"],
            action: () => world.doIfTiledFocused(actions.columnWidthExpand),
        },
        {
            name: "window-height-cycle-presets",
            description: "Height: next preset",
            defaultKeys: ["Meta+Ctrl+Shift+R"],
            action: () => world.doIfTiledFocusedOrFloating(actions.windowHeightCyclePresets, actions.floatingSizePreset.partial(false, true)),
        },
        {
            name: "window-height-cycle-presets-reverse",
            description: "Height: previous preset",
            action: () => world.doIfTiledFocusedOrFloating(actions.windowHeightCyclePresetsReverse, actions.floatingSizePreset.partial(false, false)),
        },
        {
            name: "window-height-reset",
            description: "Height: reset",
            defaultKeys: ["Meta+Ctrl+R"],
            action: () => world.doIfTiledFocused(actions.windowHeightReset),
        },
        {
            name: "columns-width-equalize",
            description: "Width: equalize visible columns",
            action: () => world.do(actions.columnsWidthEqualize),
        },
        {
            name: "columns-width-fit-visible-proportional",
            description: "Width: fit visible columns, keep proportions",
            action: () => world.do(actions.columnsWidthFitVisibleProportional),
        },
        {
            name: "columns-squeeze-left",
            description: "Scroll: squeeze left column onto screen",
            action: () => world.doIfTiledFocused(actions.columnsSqueezeLeft),
        },
        {
            name: "columns-squeeze-right",
            description: "Scroll: squeeze right column onto screen",
            action: () => world.doIfTiledFocused(actions.columnsSqueezeRight),
        },
        {
            name: "grid-scroll-focused",
            description: "Scroll: center focused window",
            defaultKeys: ["Meta+C"],
            action: () => world.doIfTiledFocusedOrFloating(actions.gridScrollFocused, actions.floatingCenter),
        },
        {
            name: "grid-scroll-left-column",
            description: "Scroll: one column left",
            action: () => world.do(actions.gridScrollLeftColumn),
        },
        {
            name: "grid-scroll-right-column",
            description: "Scroll: one column right",
            action: () => world.do(actions.gridScrollRightColumn),
        },
        {
            name: "grid-scroll-left",
            description: "Scroll: left",
            action: () => world.do(actions.gridScrollLeft),
        },
        {
            name: "grid-scroll-right",
            description: "Scroll: right",
            action: () => world.do(actions.gridScrollRight),
        },
        {
            name: "grid-scroll-start",
            description: "Scroll: to start",
            action: () => world.do(actions.gridScrollStart),
        },
        {
            name: "grid-scroll-end",
            description: "Scroll: to end",
            action: () => world.do(actions.gridScrollEnd),
        },
        {
            name: "screen-switch",
            description: "Screen: gather all columns on this screen",
            action: () => world.do(actions.screenSwitch),
        },
        {
            name: "focus-monitor-left",
            description: "Screen: focus left",
            defaultKeys: ["Meta+Shift+Left", "Meta+Shift+H"],
            action: () => world.do((cm, dm) => actions.focusMonitor("left", cm, dm)),
        },
        {
            name: "column-move-to-monitor-left",
            description: "Screen: move column left",
            defaultKeys: ["Meta+Ctrl+Shift+Left", "Meta+Ctrl+Shift+H"],
            action: () => world.doIfTiledFocused(actions.columnMoveToMonitor.partial("left")),
        },
        {
            name: "window-move-to-monitor-left",
            description: "Screen: move window left",
            action: () => world.doIfTiledFocusedOrFloating(actions.windowMoveToMonitor.partial("left"), (cm, active) => world.do((cm2, dm) => actions.floatingMoveToMonitor("left", cm2, dm, active))),
        },
        {
            name: "focus-monitor-right",
            description: "Screen: focus right",
            defaultKeys: ["Meta+Shift+Right", "Meta+Shift+L"],
            action: () => world.do((cm, dm) => actions.focusMonitor("right", cm, dm)),
        },
        {
            name: "column-move-to-monitor-right",
            description: "Screen: move column right",
            defaultKeys: ["Meta+Ctrl+Shift+Right", "Meta+Ctrl+Shift+L"],
            action: () => world.doIfTiledFocused(actions.columnMoveToMonitor.partial("right")),
        },
        {
            name: "window-move-to-monitor-right",
            description: "Screen: move window right",
            action: () => world.doIfTiledFocusedOrFloating(actions.windowMoveToMonitor.partial("right"), (cm, active) => world.do((cm2, dm) => actions.floatingMoveToMonitor("right", cm2, dm, active))),
        },
        {
            name: "focus-monitor-up",
            description: "Screen: focus up",
            defaultKeys: ["Meta+Shift+Up", "Meta+Shift+K"],
            action: () => world.do((cm, dm) => actions.focusMonitor("up", cm, dm)),
        },
        {
            name: "column-move-to-monitor-up",
            description: "Screen: move column up",
            defaultKeys: ["Meta+Ctrl+Shift+Up"],
            action: () => world.doIfTiledFocused(actions.columnMoveToMonitor.partial("up")),
        },
        {
            name: "window-move-to-monitor-up",
            description: "Screen: move window up",
            action: () => world.doIfTiledFocusedOrFloating(actions.windowMoveToMonitor.partial("up"), (cm, active) => world.do((cm2, dm) => actions.floatingMoveToMonitor("up", cm2, dm, active))),
        },
        {
            name: "focus-monitor-down",
            description: "Screen: focus down",
            defaultKeys: ["Meta+Shift+Down", "Meta+Shift+J"],
            action: () => world.do((cm, dm) => actions.focusMonitor("down", cm, dm)),
        },
        {
            name: "column-move-to-monitor-down",
            description: "Screen: move column down",
            defaultKeys: ["Meta+Ctrl+Shift+Down", "Meta+Ctrl+Shift+J"],
            action: () => world.doIfTiledFocused(actions.columnMoveToMonitor.partial("down")),
        },
        {
            name: "window-move-to-monitor-down",
            description: "Screen: move window down",
            action: () => world.doIfTiledFocusedOrFloating(actions.windowMoveToMonitor.partial("down"), (cm, active) => world.do((cm2, dm) => actions.floatingMoveToMonitor("down", cm2, dm, active))),
        },
        {
            name: "focus-monitor-next",
            description: "Screen: focus next",
            action: () => world.do((cm, dm) => actions.focusMonitor("next", cm, dm)),
        },
        {
            name: "column-move-to-monitor-next",
            description: "Screen: move column next",
            action: () => world.doIfTiledFocused(actions.columnMoveToMonitor.partial("next")),
        },
        {
            name: "window-move-to-monitor-next",
            description: "Screen: move window next",
            action: () => world.doIfTiledFocusedOrFloating(actions.windowMoveToMonitor.partial("next"), (cm, active) => world.do((cm2, dm) => actions.floatingMoveToMonitor("next", cm2, dm, active))),
        },
        {
            name: "focus-monitor-previous",
            description: "Screen: focus previous",
            action: () => world.do((cm, dm) => actions.focusMonitor("previous", cm, dm)),
        },
        {
            name: "column-move-to-monitor-previous",
            description: "Screen: move column previous",
            action: () => world.doIfTiledFocused(actions.columnMoveToMonitor.partial("previous")),
        },
        {
            name: "window-move-to-monitor-previous",
            description: "Screen: move window previous",
            action: () => world.doIfTiledFocusedOrFloating(actions.windowMoveToMonitor.partial("previous"), (cm, active) => world.do((cm2, dm) => actions.floatingMoveToMonitor("previous", cm2, dm, active))),
        },
        {
            name: "tail-move-to-next-desktop",
            description: "Desktop: move this and later columns to next",
            action: () => world.doIfTiledFocused(actions.tailMoveToNextDesktop),
        },
        {
            name: "tail-move-to-previous-desktop",
            description: "Desktop: move this and later columns to previous",
            action: () => world.doIfTiledFocused(actions.tailMoveToPreviousDesktop),
        },
        {
            name: "desktop-next",
            description: "Desktop: go to next",
            defaultKeys: ["Meta+PgDown", "Meta+U"],
            action: () => switchToDesktop(world, currentDesktopIndex(world) + 1),
        },
        {
            name: "desktop-previous",
            description: "Desktop: go to previous",
            defaultKeys: ["Meta+PgUp", "Meta+I"],
            action: () => switchToDesktop(world, currentDesktopIndex(world) - 1),
        },
        {
            name: "desktop-move-down",
            description: "Desktop: move down",
            defaultKeys: ["Meta+Shift+PgDown", "Meta+Shift+U"],
            action: () => world.do((clientManager, desktopManager) => world.dynamicDesktops.moveCurrent(desktopManager, 1)),
        },
        {
            name: "desktop-move-up",
            description: "Desktop: move up",
            defaultKeys: ["Meta+Shift+PgUp", "Meta+Shift+I"],
            action: () => world.do((clientManager, desktopManager) => world.dynamicDesktops.moveCurrent(desktopManager, -1)),
        },
        {
            name: "column-move-to-new-desktop-below",
            description: "Move column to a new desktop below this one",
            defaultKeys: ["Meta+Ctrl+Shift+PgDown", "Meta+Ctrl+Shift+U"],
            action: () => world.doIfTiledFocusedOrFloating(actions.columnMoveToNewDesktop.partial(true, true), actions.floatingMoveToNewDesktop.partial(true, true)),
        },
        {
            name: "column-move-to-new-desktop-above",
            description: "Move column to a new desktop above this one",
            defaultKeys: ["Meta+Ctrl+Shift+PgUp", "Meta+Ctrl+Shift+I"],
            action: () => world.doIfTiledFocusedOrFloating(actions.columnMoveToNewDesktop.partial(false, true), actions.floatingMoveToNewDesktop.partial(false, true)),
        },
        {
            name: "window-move-to-new-desktop-below",
            description: "Move window to a new desktop below this one",
            action: () => world.doIfTiledFocusedOrFloating(actions.windowMoveToNewDesktop.partial(true, true), actions.floatingMoveToNewDesktop.partial(true, true)),
        },
        {
            name: "window-move-to-new-desktop-above",
            description: "Move window to a new desktop above this one",
            action: () => world.doIfTiledFocusedOrFloating(actions.windowMoveToNewDesktop.partial(false, true), actions.floatingMoveToNewDesktop.partial(false, true)),
        },
        {
            name: "column-move-to-new-desktop-below-no-focus",
            description: "Desktop: move column to new below, stay on this one",
            action: () => world.doIfTiledFocusedOrFloating(actions.columnMoveToNewDesktop.partial(true, false), actions.floatingMoveToNewDesktop.partial(true, false)),
        },
        {
            name: "column-move-to-new-desktop-above-no-focus",
            description: "Desktop: move column to new above, stay on this one",
            action: () => world.doIfTiledFocusedOrFloating(actions.columnMoveToNewDesktop.partial(false, false), actions.floatingMoveToNewDesktop.partial(false, false)),
        },
        {
            name: "window-move-to-new-desktop-below-no-focus",
            description: "Desktop: move window to new below, stay on this one",
            action: () => world.doIfTiledFocusedOrFloating(actions.windowMoveToNewDesktop.partial(true, false), actions.floatingMoveToNewDesktop.partial(true, false)),
        },
        {
            name: "window-move-to-new-desktop-above-no-focus",
            description: "Desktop: move window to new above, stay on this one",
            action: () => world.doIfTiledFocusedOrFloating(actions.windowMoveToNewDesktop.partial(false, false), actions.floatingMoveToNewDesktop.partial(false, false)),
        },
        {
            name: "unset-desktop-name",
            description: "Remove the name of the current desktop (niri's unset-workspace-name)",
            action: () => world.do(() => world.dynamicDesktops.unsetName()),
        },
        {
            name: "window-close",
            description: "Window: close",
            defaultKeys: ["Meta+Q", "Alt+F4"],
            action: () => Workspace.activeWindow?.closeWindow(),
        },
        {
            name: "window-toggle-rule-opacity",
            description: "Window: toggle rule opacity",
            action: () => world.do(clientManager => {
                if (Workspace.activeWindow !== null && !Clients.isPlasmaUi(Workspace.activeWindow)) {
                    clientManager.toggleRuleOpacity(Workspace.activeWindow);
                }
            }),
        },
        {
            name: "window-toggle-fullscreen",
            description: "Window: toggle full-screen",
            defaultKeys: ["Meta+Shift+F"],
            action: () => {
                const window = Workspace.activeWindow;
                if (window !== null && window.fullScreenable && !Clients.isPlasmaUi(window)) {
                    let wasWindowed = false;
                    world.doIfTiled(window, (cm, dm, tiled) => {
                        wasWindowed = tiled.client.windowedFullScreen && window.fullScreen;
                        if (wasWindowed) {
                            tiled.makeFullScreenReal();
                        }
                    });
                    if (!wasWindowed) {
                        window.fullScreen = !window.fullScreen;
                    }
                }
            },
        },
        {
            name: "window-toggle-windowed-fullscreen",
            description: "Window: toggle windowed full-screen",
            defaultKeys: ["Meta+Ctrl+Shift+F"],
            action: () => world.doIfTiledFocused(actions.windowToggleWindowedFullScreen),
        },
        {
            name: "window-set-fullscreen",
            description: "Window: set full-screen",
            action: () => setFullScreen(world, true),
        },
        {
            name: "window-unset-fullscreen",
            description: "Window: unset full-screen (also windowed full-screen)",
            action: () => setFullScreen(world, false),
        },
        {
            name: "window-set-windowed-fullscreen",
            description: "Window: set windowed full-screen",
            action: () => setWindowedFullScreen(world, true),
        },
        {
            name: "window-unset-windowed-fullscreen",
            description: "Window: unset windowed full-screen",
            action: () => setWindowedFullScreen(world, false),
        },
        {
            name: "window-set-maximized-to-edges",
            description: "Window: set maximized to edges",
            action: () => world.doIfTiledFocused(actions.windowSetMaximizedToEdges.partial(true)),
        },
        {
            name: "window-unset-maximized-to-edges",
            description: "Window: unset maximized to edges",
            action: () => world.doIfTiledFocused(actions.windowSetMaximizedToEdges.partial(false)),
        },
        {
            name: "overview",
            description: "Overview: toggle",
            defaultKeys: ["Meta+O"],
            action: () => world.toggleOverview(),
        },
        {
            name: "settings-toggle",
            description: "Kiri: Toggle settings",
            defaultKeys: ["Meta+/"],
            action: () => world.toggleSettings(),
        },
        {
            name: "show-hotkey-overlay",
            description: "Kiri: Show hotkey overlay",
            defaultKeys: ["Meta+Shift+/"],
            action: () => world.toggleHotkeyOverlay(),
        },
        {
            name: "overview-open",
            description: "Overview: open",
            action: () => world.openOverview(),
        },
        {
            name: "overview-close",
            description: "Overview: close",
            action: () => world.closeOverview(),
        },
    ];
}
// niri's set-window-fullscreen and unset-window-fullscreen
function setFullScreen(world, fullScreen) {
    const window = Workspace.activeWindow;
    if (window === null || !window.fullScreenable || Clients.isPlasmaUi(window)) {
        return;
    }
    let windowed = false;
    world.doIfTiled(window, (cm, dm, tiled) => {
        windowed = tiled.client.windowedFullScreen && window.fullScreen;
        if (windowed && fullScreen) {
            tiled.makeFullScreenReal();
        }
        else if (windowed) {
            tiled.toggleWindowedFullScreen();
        }
    });
    if (!windowed && window.fullScreen !== fullScreen) {
        window.fullScreen = fullScreen;
    }
}
// niri's set-windowed-fullscreen and unset-windowed-fullscreen
function setWindowedFullScreen(world, windowed) {
    world.doIfTiledFocused((cm, dm, window) => {
        if ((window.client.windowedFullScreen && window.client.kwinClient.fullScreen) !== windowed) {
            window.toggleWindowedFullScreen();
        }
    });
}
function switchToPreviousDesktop(world) {
    const output = world.getFocusedOutput();
    const previous = world.getPreviousDesktop(output);
    if (previous !== null && Workspace.desktops.includes(previous)) {
        gotoDesktop(previous, "previous-desktop", output);
    }
}
function currentDesktopIndex(world) {
    return Workspace.desktops.indexOf(world.getFocusedKwinDesktop());
}
function switchToDesktop(world, index) {
    const desktop = Workspace.desktops[index];
    if (desktop !== undefined) {
        gotoDesktop(desktop, shortcutEvent === null ? "focus-desktop" : "focus-desktop " + shortcutEvent, world.getFocusedOutput());
    }
}
// like niri's workspace-auto-back-and-forth, asking for the desktop that is shown goes to the previous one
function focusDesktop(world, index) {
    const desktop = Workspace.desktops[index];
    if (desktop === undefined) {
        return;
    }
    if (world.desktopAutoBackAndForth && desktop === world.getFocusedKwinDesktop()) {
        switchToPreviousDesktop(world);
    }
    else {
        switchToDesktop(world, index);
    }
}
function boundDesktopIndex(world, slot) {
    const name = world.desktopBindNames[slot];
    const desktop = name === undefined ? undefined : world.dynamicDesktops.findByName(name);
    return desktop === undefined ? -1 : Workspace.desktops.indexOf(desktop);
}
function getNumKeyBindings(world, actions) {
    return [
        {
            name: "desktop-{}",
            description: "Desktop: go to {}",
            defaultModifiers: "Meta",
            action: (i) => focusDesktop(world, actions.config.clampDesktopIndex(i)),
        },
        {
            name: "focus-{}",
            description: "Focus: column {}",
            action: (i) => world.do(actions.focus.partial(i)),
        },
        {
            name: "focus-window-in-column-{}",
            description: "Focus: window {} in column",
            action: (i) => world.doFocusLayered(actions.focusWindowInColumn.partial(i), () => { }),
        },
        {
            name: "window-move-to-column-{}",
            description: "Move: window to column {}",
            action: (i) => world.doIfTiledFocused(actions.windowMoveToColumn.partial(i)),
        },
        {
            name: "column-move-to-column-{}",
            description: "Move: column to position {}",
            action: (i) => world.doIfTiledFocused(actions.columnMoveToColumn.partial(i)),
        },
        {
            name: "column-move-to-desktop-{}",
            defaultModifiers: "Meta+Ctrl",
            description: "Desktop: move column to {}",
            action: (i) => world.doIfTiledFocusedOrFloating(actions.columnMoveToDesktop.partial(i), actions.floatingMoveToDesktop.partial(i, true)),
        },
        {
            name: "window-move-to-desktop-{}",
            description: "Desktop: move window to {}",
            action: (i) => world.doIfTiledFocusedOrFloating(actions.windowMoveToDesktop.partial(i), actions.floatingMoveToDesktop.partial(i, true)),
        },
        {
            name: "column-width-set-{}",
            description: "Width: preset {} (the \"Widths to set\" list in Kiri's Layout settings)",
            action: (i) => {
                const change = actions.config.columnWidthChanges[i];
                if (change !== undefined) {
                    world.doIfTiledFocusedOrFloating(actions.columnWidthSet.partial(change), actions.floatingSizeSet.partial(true, change));
                }
            },
        },
        {
            name: "window-height-set-{}",
            description: "Height: preset {} (the \"Heights to set\" list in Kiri's Layout settings)",
            action: (i) => {
                const change = actions.config.windowHeightChanges[i];
                if (change !== undefined) {
                    world.doIfTiledFocusedOrFloating(actions.windowHeightSet.partial(change), actions.floatingSizeSet.partial(false, change));
                }
            },
        },
        {
            name: "column-move-to-column-no-focus-{}",
            description: "Move: column to position {}, keep the focus in place",
            action: (i) => world.doIfTiledFocused(actions.columnMoveNoFocus.partial(i)),
        },
        {
            name: "column-move-to-desktop-no-focus-{}",
            description: "Desktop: move column to {}, stay on this one",
            action: (i) => world.doIfTiledFocusedOrFloating((cm, dm, window, column, grid) => actions.columnMoveToDesktop(i, cm, dm, window, column, grid, false), actions.floatingMoveToDesktop.partial(i, false)),
        },
        {
            name: "window-move-to-desktop-no-focus-{}",
            description: "Desktop: move window to {}, stay on this one",
            action: (i) => world.doIfTiledFocusedOrFloating((cm, dm, window, column, grid) => actions.windowMoveToDesktop(i, cm, dm, window, column, grid, false), actions.floatingMoveToDesktop.partial(i, false)),
        },
        {
            name: "tail-move-to-desktop-{}",
            description: "Desktop: move this and later columns to {}",
            action: (i) => world.doIfTiledFocused(actions.tailMoveToDesktop.partial(i)),
        },
        {
            name: "move-desktop-to-index-{}",
            description: "Move the current desktop to position {} (niri's move-workspace-to-index)",
            action: (i) => world.do((clientManager, desktopManager) => world.dynamicDesktops.moveCurrentToIndex(desktopManager, i)),
        },
        {
            name: "desktop-named-{}",
            description: "Go to named desktop {} (niri's focus-workspace \"name\")",
            action: (i) => {
                const index = boundDesktopIndex(world, i);
                if (index >= 0) {
                    focusDesktop(world, index);
                }
            },
        },
        {
            name: "column-move-to-desktop-named-{}",
            description: "Move column to named desktop {} (niri's move-column-to-workspace \"name\")",
            action: (i) => {
                const index = boundDesktopIndex(world, i);
                if (index >= 0) {
                    world.doIfTiledFocusedOrFloating(actions.columnMoveToDesktop.partial(index), actions.floatingMoveToDesktop.partial(index, true));
                }
            },
        },
        {
            name: "window-move-to-desktop-named-{}",
            description: "Move window to named desktop {} (niri's move-window-to-workspace \"name\")",
            action: (i) => {
                const index = boundDesktopIndex(world, i);
                if (index >= 0) {
                    world.doIfTiledFocusedOrFloating(actions.windowMoveToDesktop.partial(index), actions.floatingMoveToDesktop.partial(index, true));
                }
            },
        },
        {
            name: "set-desktop-name-{}",
            description: "Name this desktop with name {} (niri's set-workspace-name)",
            action: (i) => {
                const name = world.desktopBindNames[i];
                if (name !== undefined) {
                    world.do(() => world.dynamicDesktops.setName(name));
                }
            },
        },
    ];
}
// Converts key sequences like "Meta+Shift+H" into Qt's key codes, which is what kglobalaccel takes over D-Bus.
const keyModifiers = {
    shift: 0x02000000,
    ctrl: 0x04000000,
    alt: 0x08000000,
    meta: 0x10000000,
};
const namedKeys = {
    escape: 0x01000000,
    tab: 0x01000001,
    backspace: 0x01000003,
    return: 0x01000004,
    enter: 0x01000005,
    insert: 0x01000006,
    delete: 0x01000007,
    print: 0x01000009,
    home: 0x01000010,
    end: 0x01000011,
    left: 0x01000012,
    up: 0x01000013,
    right: 0x01000014,
    down: 0x01000015,
    pgup: 0x01000016,
    pageup: 0x01000016,
    pgdown: 0x01000017,
    pagedown: 0x01000017,
    space: 0x20,
};
function parseKeySequence(keySequence) {
    // split on "+", but a trailing "+" is the plus key itself (e.g. "Meta++", or just "+")
    const parts = keySequence === "+" ? ["+"] : keySequence.endsWith("++") ?
        [...keySequence.slice(0, -2).split("+"), "+"] :
        keySequence.split("+");
    const key = parts.pop();
    let code = 0;
    for (const modifier of parts) {
        const modifierCode = keyModifiers[modifier.trim().toLowerCase()];
        if (modifierCode === undefined) {
            return undefined;
        }
        code |= modifierCode;
    }
    const keyCode = parseKey(key.trim());
    if (keyCode === undefined) {
        return undefined;
    }
    return code | keyCode;
}
function parseKey(key) {
    const named = namedKeys[key.toLowerCase()];
    if (named !== undefined) {
        return named;
    }
    const fKey = key.match(/^F([1-9][0-9]?)$/i);
    if (fKey !== null && Number(fKey[1]) <= 35) {
        return 0x01000030 + Number(fKey[1]) - 1;
    }
    if (key.length === 1) {
        const c = key.toUpperCase().charCodeAt(0);
        if (c > 0x20 && c < 0x7f) {
            return c;
        }
    }
    return undefined;
}
// KWin hands kglobalaccel the key a shortcut produces, with the Shift that was used to type it taken away
// ("Meta+Shift+=" arrives as "Meta++", "Meta+Shift+-" as "Meta+_"), so on a US layout a key written with Shift and
// a symbol key never matches. This is the form that does match (the original is registered too, for other layouts).
const usShiftedSymbols = {
    "1": "!", "2": "@", "3": "#", "4": "$", "5": "%", "6": "^", "7": "&", "8": "*", "9": "(", "0": ")",
    "-": "_", "=": "+", "[": "{", "]": "}", ";": ":", "'": "\"", ",": "<", ".": ">", "/": "?", "\\": "|", "`": "~",
};
function shiftedSymbolVariant(code) {
    const shift = keyModifiers["shift"];
    if ((code & shift) === 0) {
        return undefined;
    }
    const key = code & 0x01ffffff;
    const symbol = key >= 0x20 && key < 0x7f ? usShiftedSymbols[String.fromCharCode(key)] : undefined;
    return symbol === undefined ? undefined : (code & ~shift & ~0x01ffffff) | symbol.charCodeAt(0);
}
function catchWrap(f) {
    return () => {
        try {
            f();
        }
        catch (error) {
            log(error);
            log(error.stack);
        }
    };
}
// the actions after which niri calls maybe_warp_cursor_to_focus; the others never move the pointer
const WARPING_SHORTCUTS = new Set([
    "focus-left", "focus-right", "focus-up", "focus-down", "focus-next", "focus-previous", "focus-start", "focus-end",
    "focus-column-right-or-first", "focus-column-left-or-last", "focus-window-down-or-column-left",
    "focus-window-down-or-column-right", "focus-window-up-or-column-left", "focus-window-up-or-column-right",
    "focus-window-top", "focus-window-bottom", "focus-window-down-or-top", "focus-window-up-or-bottom",
    "focus-window-or-desktop-down", "focus-window-or-desktop-up", "focus-window-previous", "focus-floating", "focus-tiling",
    "window-switch-focus-floating-tiling", "window-move-left", "window-move-right", "window-consume-or-expel-left",
    "window-consume-or-expel-right", "window-expel-from-column", "window-move-up", "window-move-down",
    "window-move-down-or-to-desktop-down", "window-move-up-or-to-desktop-up", "window-swap-left", "window-swap-right",
    "column-display-normal", "column-display-tabbed", "column-toggle-tabbed", "column-move-left", "column-move-right",
    "column-move-start", "column-move-end", "column-move-to-next-desktop", "column-move-to-previous-desktop",
    "window-move-to-next-desktop", "window-move-to-previous-desktop", "desktop-previous-used", "desktop-next",
    "desktop-previous",
    "focus-window-previous-workspace", "focus-window-previous-output", "focus-window-previous-app",
    "focus-window-previous-workspace-app", "focus-window-previous-output-app",
    "window-focus-next-mark", "window-focus-previous-mark",
    "column-move-left-no-focus", "column-move-right-no-focus", "column-move-start-no-focus", "column-move-end-no-focus",
    "window-move-up-no-focus", "window-move-down-no-focus", "window-swap-left-no-focus", "window-swap-right-no-focus",
    "column-move-to-next-desktop-no-focus", "column-move-to-previous-desktop-no-focus",
    "window-move-to-next-desktop-no-focus", "window-move-to-previous-desktop-no-focus",
]);
const WARPING_PREFIXES = ["desktop-", "focus-", "focus-window-in-column-", "window-move-to-column-", "column-move-to-column-", "column-move-to-desktop-", "window-move-to-desktop-",
    "column-move-to-column-no-focus-", "column-move-to-desktop-no-focus-", "window-move-to-desktop-no-focus-"];
const WARPING_BOTH = new Set(["screen-switch"]);
for (const direction of ["left", "right", "up", "down", "next", "previous"]) {
    WARPING_BOTH.add(`focus-monitor-${direction}`);
    WARPING_BOTH.add(`column-move-to-monitor-${direction}`);
    WARPING_BOTH.add(`window-move-to-monitor-${direction}`);
}
function warpsCursor(name) {
    return WARPING_SHORTCUTS.has(name) || WARPING_BOTH.has(name) ||
        (/-\d+$/.test(name) && WARPING_PREFIXES.some(prefix => name.startsWith(prefix)));
}
function warpAfter(name, action) {
    if (!warpsCursor(name)) {
        return action;
    }
    return () => {
        requestCursorWarp(WARPING_BOTH.has(name));
        try {
            action();
        }
        finally {
            // actions that do not arrange anything still warp; flushCursorWarp keeps the request until the window is on
            // the desktop shown
            flushCursorWarp();
        }
    };
}
function getShortcuts(world, actions) {
    const shortcuts = getKeyBindings(world, actions).map(keyBinding => ({
        name: keyBinding.name,
        description: tr(keyBinding.description),
        defaultKeys: keyBinding.defaultKeys ?? [],
        action: warpAfter(keyBinding.name, keyBinding.action),
    }));
    for (const numKeyBinding of getNumKeyBindings(world, actions)) {
        for (let i = 0; i < (numKeyBinding.count ?? 12); i++) {
            const numKey = String(i + 1);
            shortcuts.push({
                name: applyMacro(numKeyBinding.name, numKey),
                description: applyMacro(tr(numKeyBinding.description), numKey),
                defaultKeys: numKeyBinding.defaultModifiers !== undefined && i < 9 ? [`${numKeyBinding.defaultModifiers}+${numKey}`] : [],
                action: warpAfter(applyMacro(numKeyBinding.name, numKey), () => numKeyBinding.action(i)),
            });
        }
    }
    return shortcuts;
}
// holding a key repeats its action like in niri, except close, overview and the toggles
const NO_REPEAT = new Set([
    "window-close", "overview", "window-toggle-floating", "window-toggle-fullscreen", "window-toggle-windowed-fullscreen", "window-move-to-floating",
    "window-move-to-tiling", "window-tile-left", "window-tile-right", "window-tile-up", "window-tile-down", "column-toggle-tabbed", "column-display-normal", "column-display-tabbed", "column-toggle-pin-start", "column-toggle-pin-end",
    "column-width-maximize", "column-width-expand", "window-maximize-to-edges", "window-switch-focus-floating-tiling",
    "desktop-previous-used", "screen-switch", "overview-open", "overview-close", "show-hotkey-overlay", "window-toggle-mark",
]);
const GAINED_DEFAULT_KEYS = new Set([
    "window-height-cycle-presets", "window-height-reset", "column-width-expand", "cycle-preset-widths-reverse",
]);
// the kiri-mode switch (tools/install.sh): no Kiri action takes it
const RESERVED_KEYS = ["Meta+Ctrl+Shift+K"];
function withoutReserved(keys) {
    const reserved = parseKeys(RESERVED_KEYS);
    return keys.filter(key => !reserved.includes(key));
}
var KGlobalAccel;
(function (KGlobalAccel) {
    KGlobalAccel.path = "/kglobalaccel";
    KGlobalAccel.iface = "org.kde.KGlobalAccel";
    KGlobalAccel.componentIface = "org.kde.kglobalaccel.Component";
    KGlobalAccel.component = "kiri";
    KGlobalAccel.componentFriendly = "Kiri";
    KGlobalAccel.setPresent = 2;
    KGlobalAccel.noAutoloading = 4;
    KGlobalAccel.isDefault = 8;
    function call(member, types, args, resolve = () => { }) {
        kglobalaccel.call(KGlobalAccel.path, KGlobalAccel.iface, member, types, args, resolve);
    }
    KGlobalAccel.call = call;
})(KGlobalAccel || (KGlobalAccel = {}));
// every action has two key fields (primary and alternate), "key1_<name>" and "key2_<name>"; a key typed there wins over
// the Shortcuts page; "none" in them (and no key) leaves the action without a key, even if it has a default
function shortcutConfigName(slot, shortcutName) {
    return `key${slot}_${shortcutName.replace(/-/g, "_")}`;
}
function getShortcutConfigDef() {
    const empty = {};
    const entries = [];
    for (const shortcut of getShortcuts(empty, empty)) {
        for (const slot of [1, 2]) {
            entries.push({ name: shortcutConfigName(slot, shortcut.name), type: "String", default: "" });
        }
    }
    return entries;
}
function readShortcutKeys(readConfig) {
    const empty = {};
    const result = {};
    for (const shortcut of getShortcuts(empty, empty)) {
        const keys = [1, 2]
            .map(slot => String(readConfig(shortcutConfigName(slot, shortcut.name)) ?? "").trim())
            .filter(key => key !== "" && key.toLowerCase() !== "none");
        if (keys.length > 0) {
            result[shortcut.name] = keys;
        }
        else if ([1, 2].some(slot => String(readConfig(shortcutConfigName(slot, shortcut.name)) ?? "").trim().toLowerCase() === "none")) {
            result[shortcut.name] = [];
        }
    }
    return result;
}
// registers Kiri's shortcuts in their own group in Plasma's Shortcuts settings; Plasma shortcuts with the same keys are
// switched off in memory while Kiri runs
const SHORTCUT_BATCH = 12;
class KeyBindings {
    constructor(world, config, shortcutKeys = {}) {
        this.actions = new Map();
        this.activeKeys = new Set();
        this.borrowed = new Map();
        this.kiriKeys = new Map();
        // actions kglobalacceld said have no keys: nothing to let go of when Kiri stops
        this.keyless = new Set();
        this.destroyed = false;
        this.registerDelayer = null;
        const shortcuts = this.setActions(world, config);
        this.priorityDelayer = new Delayer(3000, () => this.takePriority());
        // ~200 shortcuts are ~600 D-Bus calls on KWin's main thread, so they go in small batches after the first layout
        let next = 0;
        let pending = shortcuts.length;
        const batchDelayer = new Delayer(1, () => registerBatch());
        this.registerDelayer = batchDelayer;
        const registerBatch = () => {
            if (this.destroyed) {
                return;
            }
            if (next === 0) {
                removeOldShortcuts();
            }
            const end = Math.min(next + SHORTCUT_BATCH, shortcuts.length);
            for (; next < end; next++) {
                this.registerShortcut(shortcuts[next], shortcutKeys, () => {
                    pending--;
                    if (pending === 0) {
                        syncTwins(this.kiriKeys, () => this.destroyed, () => {
                            this.takePriority();
                            this.priorityDelayer.run();
                        });
                    }
                });
            }
            if (next < shortcuts.length) {
                batchDelayer.run();
            }
        };
        batchDelayer.run();
    }
    registerShortcut(shortcut, shortcutKeys, registered) {
        const actionId = [KGlobalAccel.component, shortcut.name, KGlobalAccel.componentFriendly, shortcut.description];
        const defaultKeys = withoutReserved(parseKeys(shortcut.defaultKeys));
        KGlobalAccel.call("doRegister", ["as"], [actionId]);
        KGlobalAccel.call("setShortcut", ["as", "ai", "u"], [actionId, defaultKeys, KGlobalAccel.isDefault]);
        // keys typed in Kiri's settings replace the stored ones (NoAutoloading); otherwise stored keys are kept (autoloading)
        const userKeys = withoutReserved(parseKeys(shortcutKeys[shortcut.name] ?? []));
        const unbound = shortcutKeys[shortcut.name]?.length === 0;
        const flags = userKeys.length > 0 || unbound ? KGlobalAccel.setPresent | KGlobalAccel.noAutoloading : KGlobalAccel.setPresent;
        KGlobalAccel.call("setShortcut", ["as", "ai", "u"], [actionId, userKeys.length > 0 || unbound ? userKeys : defaultKeys, flags], (storedKeys) => {
            if (this.destroyed) {
                return;
            }
            let keys = plainKeys(storedKeys);
            if (withoutReserved(keys).length < keys.length) {
                keys = withoutReserved(keys);
                KGlobalAccel.call("setShortcut", ["as", "ai", "u"], [actionId, keys, KGlobalAccel.setPresent | KGlobalAccel.noAutoloading]);
            }
            if (!unbound && userKeys.length === 0 && defaultKeys.length > 0 && keys.length === 0 && GAINED_DEFAULT_KEYS.has(shortcut.name)) {
                // kglobalacceld stored "no key" for these actions earlier, so the default never took effect: set it once more
                KGlobalAccel.call("setShortcut", ["as", "ai", "u"], [actionId, defaultKeys, KGlobalAccel.setPresent | KGlobalAccel.noAutoloading], (newKeys) => {
                    for (const key of newKeys ?? []) {
                        this.activeKeys.add(key);
                    }
                    if (plainKeys(newKeys).length > 0) {
                        this.keyless.delete(shortcut.name);
                    }
                });
            }
            for (const key of keys) {
                this.activeKeys.add(key);
            }
            if (storedKeys !== undefined && keys.length === 0) {
                this.keyless.add(shortcut.name);
            }
            this.kiriKeys.set(shortcut.name, keys);
            registered();
        });
    }
    // points the shortcuts at a new world, keeping the registrations
    setActions(world, config) {
        const shortcuts = getShortcuts(world, new Actions(config));
        this.actions.clear();
        for (const shortcut of shortcuts) {
            this.actions.set(shortcut.name, catchWrap(shortcut.action));
        }
        kglobalaccel.onPressed = (name) => runShortcutEvent(name, "press", () => this.actions.get(name)?.());
        kglobalaccel.onRepeated = (name) => {
            if (!NO_REPEAT.has(name)) {
                runShortcutEvent(name, "repeat", () => this.actions.get(name)?.());
            }
        };
        kglobalaccel.onReleased = (name) => {
            if (name.startsWith("desktop-")) {
                log("shortcut", name, "release");
            }
        };
        // keys set from outside (the Shortcuts settings): what Kiri knew of that action's keys is no longer true
        kglobalaccel.onChanged = (component, name) => {
            if (component === KGlobalAccel.component) {
                this.keyless.delete(name);
            }
        };
        return shortcuts;
    }
    takePriority() {
        if (this.destroyed) {
            return;
        }
        for (const key of this.activeKeys) {
            KGlobalAccel.call("getGlobalShortcutsByKey", ["i"], [key], (infos) => {
                if (this.destroyed) {
                    return;
                }
                for (const info of infos ?? []) {
                    const actionUnique = String(info[0]);
                    const componentUnique = String(info[2]);
                    if (componentUnique === KGlobalAccel.component) {
                        continue;
                    }
                    const actionId = [componentUnique, actionUnique, "", ""];
                    log("taking over", componentUnique, actionUnique);
                    this.borrowed.set(componentUnique + "/" + actionUnique, actionId);
                    KGlobalAccel.call("setInactive", ["as"], [actionId]);
                }
            });
        }
    }
    static resetToDefaultKeys(names) {
        const empty = {};
        for (const shortcut of getShortcuts(empty, empty)) {
            if (names.includes(shortcut.name)) {
                const actionId = [KGlobalAccel.component, shortcut.name, KGlobalAccel.componentFriendly, shortcut.description];
                KGlobalAccel.call("setShortcut", ["as", "ai", "u"], [actionId, parseKeys(shortcut.defaultKeys), KGlobalAccel.setPresent | KGlobalAccel.noAutoloading]);
            }
        }
    }
    destroy() {
        this.destroyed = true;
        this.registerDelayer?.destroy();
        this.priorityDelayer.destroy();
        kglobalaccel.onPressed = null;
        kglobalaccel.onRepeated = null;
        kglobalaccel.onReleased = null;
        kglobalaccel.onChanged = null;
        // kglobalacceld runs inside KWin and every call holds KWin's main thread for a moment (~1 ms, more after many
        // starts): only the actions that hold keys, or whose keys are not known, let them go. Most of Kiri's ~360
        // actions have none, and a switch to Plasma mode waits for this
        for (const name of this.actions.keys()) {
            if (!this.keyless.has(name)) {
                KGlobalAccel.call("setInactive", ["as"], [[KGlobalAccel.component, name, "", ""]]);
            }
        }
        for (const actionId of this.borrowed.values()) {
            KGlobalAccel.call("setShortcut", ["as", "ai", "u"], [actionId, [], KGlobalAccel.setPresent]);
        }
    }
}
function parseKeys(keySequences) {
    const keys = [];
    for (const keySequence of keySequences) {
        const key = parseKeySequence(keySequence);
        if (key === undefined) {
            log("invalid key:", keySequence);
            continue;
        }
        keys.push(key);
        const variant = shiftedSymbolVariant(key);
        if (variant !== undefined) {
            keys.push(variant);
        }
    }
    return keys;
}
// Plasma-mode twins: KWin's own action for what a Kiri action does gets the same keys, so they work after `kiri-mode plasma`
const KWIN_TWINS = {
    "grid-scroll-focused": "Window Move Center",
    "window-close": "Window Close",
    "window-toggle-fullscreen": "Window Fullscreen",
    "window-maximize-to-edges": "Window Maximize",
    "desktop-next": "Switch to Next Desktop",
    "desktop-previous": "Switch to Previous Desktop",
    "overview": "Overview",
};
function twinOf(kiriName) {
    const desktop = /^desktop-(\d+)$/.exec(kiriName);
    return desktop !== null ? "Switch to Desktop " + desktop[1] : KWIN_TWINS[kiriName];
}
// what Kiri gave to KWin's actions, kept in ~/.config/kiri-twins.conf: "action name~key.key|action name~key" (Qt key codes)
function readTwinRecord() {
    const record = new Map();
    for (const entry of String(twinStore.given ?? "").split("|")) {
        const [name, keys] = entry.split("~");
        if (name && keys) {
            record.set(name, keys.split(".").map(Number).filter(key => key > 0));
        }
    }
    return record;
}
function writeTwinRecord(record) {
    const text = Array.from(record).filter(([, keys]) => keys.length > 0).map(([name, keys]) => name + "~" + keys.join(".")).join("|");
    if (text !== twinStore.given) {
        twinStore.given = text;
        twinStore.sync();
    }
}
function plainKeys(keys) {
    const result = [];
    for (let i = 0; i < (keys?.length ?? 0); i++) {
        const key = Number(typeof keys[i] === "object" && keys[i] !== null ? keys[i].value : keys[i]);
        if (key > 0) {
            result.push(key);
        }
    }
    return result;
}
function sameKeys(a, b) {
    return a.length === b.length && a.every(key => b.includes(key));
}
// gives the twins their keys; keys that another action uses are never taken
function syncTwins(kiriKeys, isDestroyed, done) {
    kglobalshortcutsrc.sync();
    kglobalaccel.call("/component/kwin", KGlobalAccel.componentIface, "shortcutNames", [], [], (names) => {
        const existing = new Set(names ?? []);
        const pairs = [];
        for (const [kiriName] of kiriKeys) {
            const twin = twinOf(kiriName);
            if (twin !== undefined && existing.has(twin)) {
                pairs.push([kiriName, twin]);
            }
        }
        const record = readTwinRecord();
        const next = (i) => {
            if (isDestroyed() || i >= pairs.length) {
                if (!isDestroyed()) {
                    writeTwinRecord(record);
                }
                done();
                return;
            }
            syncTwin(pairs[i][1], plainKeys(kiriKeys.get(pairs[i][0])), record, () => next(i + 1));
        };
        next(0);
    });
}
// KWin's own default keys of an action, from ~/.config/kglobalshortcutsrc, read through a Settings object in main.qml
function kwinDefaultKeys(twin) {
    const entry = kglobalshortcutsrc.value(twin, undefined);
    const fields = typeof entry === "string" ? [entry] : Array.from(entry ?? []);
    if (fields.length < 2) {
        return undefined;
    }
    const keys = [];
    for (const text of String(fields[1]).split("\t")) {
        const key = parseKeySequence(text.trim());
        if (key !== undefined) {
            keys.push(key);
        }
    }
    return keys;
}
function syncTwin(twin, wanted, record, done) {
    const id = ["kwin", twin, "", ""];
    KGlobalAccel.call("shortcut", ["as"], [id], (current) => {
        if (current === undefined) {
            done();
            return;
        }
        const now = plainKeys(current);
        const given = record.get(twin) ?? [];
        const base = given.length > 0 && given.every(key => now.includes(key)) ? now.filter(key => !given.includes(key)) : now;
        if (!sameKeys(base, kwinDefaultKeys(twin) ?? [])) {
            record.delete(twin);
            done();
            return;
        }
        const candidates = wanted.filter((key, i) => !base.includes(key) && wanted.indexOf(key) === i).slice(0, Math.max(0, 4 - base.length));
        const free = [];
        const check = (i) => {
            if (i < candidates.length) {
                KGlobalAccel.call("getGlobalShortcutsByKey", ["i"], [candidates[i]], (infos) => {
                    const taken = infos === undefined || Array.from(infos).some(info => String(info[2]) !== KGlobalAccel.component && !(String(info[2]) === "kwin" && String(info[0]) === twin));
                    if (!taken) {
                        free.push(candidates[i]);
                    }
                    check(i + 1);
                });
                return;
            }
            if (free.length > 0) {
                record.set(twin, free);
            }
            else {
                record.delete(twin);
            }
            const keys = base.concat(free);
            if (!sameKeys(keys, now)) {
                log("twin", twin, "gets", free.length, "key(s)");
                KGlobalAccel.call("setForeignShortcut", ["as", "ai"], [id, keys]);
            }
            done();
        };
        check(0);
    });
}
// actions that were taken out, so they don't linger on Plasma's Shortcuts page
const RETIRED_ACTIONS = [];
function removeOldShortcuts() {
    for (const name of RETIRED_ACTIONS) {
        KGlobalAccel.call("unregister", ["s", "s"], [KGlobalAccel.component, name]);
    }
    kglobalaccel.call("/component/kwin", KGlobalAccel.componentIface, "shortcutNames", [], [], (names) => {
        for (const name of names ?? []) {
            if (name.startsWith("kiri-")) {
                KGlobalAccel.call("unregister", ["s", "s"], ["kwin", name]);
            }
        }
    });
}
class Column {
    constructor(grid, leftColumn) {
        this.tiledFromFloating = false; // the window-tile-* actions tiled it from floating: window-tile-down floats it again
        this.normalSizing = true;
        this.homeOutput = undefined;
        this.minHeightsSeen = [];
        // while the user resizes: the geometry the pointer asks for, before the client has committed it
        this.userResizeTarget = null;
        this.beyondView = false;
        // the width was set by the user (shortcut, preset, equalize, pointer): maximizeSingleColumn leaves such a column alone
        this.widthSetByUser = false;
        // the width is in logical pixels (set-column-width 400, pointer resize), not a share of the working area
        this.fixedWidth = false;
        this.gridX = 0;
        this.width = 0;
        this.windows = new LinkedList();
        this.tabbed = grid.config.tabbedColumnsByDefault;
        this.focusTaker = null;
        this.grid = grid;
        this.grid.onColumnAdded(this, leftColumn);
    }
    moveToGrid(targetGrid, leftColumn, passFocus = this.isFocused() ? 1 /* FocusPassing.Type.Immediate */ : 0 /* FocusPassing.Type.None */) {
        if (targetGrid === this.grid) {
            this.grid.moveColumn(this, leftColumn);
        }
        else {
            const fromArea = this.grid.desktop.tilingArea;
            this.grid.onColumnRemoved(this, passFocus);
            this.grid = targetGrid;
            targetGrid.onColumnAdded(this, leftColumn);
            this.refitToArea(fromArea.width, this.width, this.fixedWidth, fromArea.height);
            for (const window of this.windows.iterator()) {
                window.client.kwinClient.desktops = [targetGrid.desktop.kwinDesktop];
            }
            // KWin does not announce the activation of the active window again, so the new grid learns of the focus here
            const focused = this.getWindows().find(window => window.isFocused());
            if (focused !== undefined) {
                this.onWindowFocused(focused);
            }
        }
    }
    // like niri on another output: a share of the working area stays the same share, a fixed width keeps its pixels; heights stay shares
    refitToArea(fromAreaWidth, fromWidth, fixed, fromAreaHeight) {
        const area = this.grid.desktop.tilingArea;
        const gap = this.grid.config.gapsInnerHorizontal;
        if (fromAreaWidth !== area.width && fromWidth > 0) {
            const width = fixed ? fromWidth : Math.round((fromWidth + gap) / (fromAreaWidth + gap) * (area.width + gap) - gap);
            this.setWidth(width, true, true);
            this.presetIndex = undefined;
            this.presetWidth = undefined;
            this.fixedWidth = fixed;
        }
        if (fromAreaHeight !== area.height && this.windows.length() > 0) {
            this.convertHeightsToAuto();
            this.resizeWindows();
        }
    }
    isToTheLeftOf(other) {
        return this.gridX < other.gridX;
    }
    isToTheRightOf(other) {
        return this.gridX > other.gridX;
    }
    moveWindowUp(window) {
        this.windows.moveBack(window);
        this.grid.desktop.onLayoutChanged();
    }
    moveWindowDown(window) {
        this.windows.moveForward(window);
        this.grid.desktop.onLayoutChanged();
    }
    getWindows() {
        return Array.from(this.windows.iterator());
    }
    getWindowCount() {
        return this.windows.length();
    }
    isEmpty() {
        return this.getWindowCount() === 0;
    }
    getFirstWindow() {
        return this.windows.getFirst();
    }
    getLastWindow() {
        return this.windows.getLast();
    }
    getAboveWindow(window) {
        return this.windows.getPrev(window);
    }
    getBelowWindow(window) {
        return this.windows.getNext(window);
    }
    getWidth() {
        if (this.fillsWidth()) {
            return this.grid.desktop.tilingArea.width;
        }
        // maximizeSingleColumn: the lone column is shown at full width; `width` (and the windows' preferred width) stay
        // the column's own, so it goes back to them when another column appears
        return this.isAutoFullWidth() ? this.getMaxWidth() : this.width;
    }
    // the width the column has apart from maximizeSingleColumn
    getRegularWidth() {
        return this.fillsWidth() ? this.grid.desktop.tilingArea.width : this.width;
    }
    isAutoFullWidth() {
        return this.grid.desktop.profile.desktop.maximizeSingleColumn &&
            !this.widthSetByUser &&
            this.grid.getFirstColumn() === this &&
            this.grid.getLastColumn() === this &&
            !this.fillsWidth();
    }
    fillsWidth() {
        for (const window of this.windows.iterator()) {
            if (window.fillsWidth()) {
                return true;
            }
        }
        return false;
    }
    isNormalSizing() {
        for (const window of this.windows.iterator()) {
            if (window.fillsWidth() || window.fillsHeight()) {
                return false;
            }
        }
        return true;
    }
    // a window changed its full-screen or maximized state; returns true when the column is back to its normal size
    updateSizingMode(scrollX) {
        const normal = this.isNormalSizing();
        if (normal === this.normalSizing) {
            return false;
        }
        this.normalSizing = normal;
        if (!normal) {
            this.grid.onColumnSizingLeftNormal(this, scrollX);
        }
        return normal;
    }
    getOverflow() {
        let overflowLeft = 0;
        let overflowRight = 0;
        for (const window of this.windows.iterator()) {
            const [left, right] = window.getOverflow();
            overflowLeft = Math.max(overflowLeft, left);
            overflowRight = Math.max(overflowRight, right);
        }
        return [overflowLeft, overflowRight];
    }
    getMinWidth() {
        let maxMinWidth = Column.minWidth;
        for (const window of this.windows.iterator()) {
            const minWidth = window.client.getMinWidth();
            if (minWidth > maxMinWidth) {
                maxMinWidth = minWidth;
            }
        }
        return Math.min(maxMinWidth, this.grid.desktop.tilingArea.width); // min width mustn't exceed tilingArea width
    }
    getMaxWidth(beyondView = false) {
        let minMaxWidth = this.grid.desktop.tilingArea.width * (beyondView ? Column.maxWidthBeyondView : 1);
        for (const window of this.windows.iterator()) {
            const maxWidth = window.client.getMaxWidth();
            if (maxWidth > 0 && maxWidth < minMaxWidth) {
                minMaxWidth = maxWidth;
            }
        }
        return Math.max(minMaxWidth, this.getMinWidth()); // max width mustn't be lower than min width
    }
    // the width was asked for by a width step and may exceed the screen
    setWidth(width, setPreferred, keepPreset = false, beyondView = false) {
        const wasAutoFull = this.isAutoFullWidth();
        if (setPreferred && !keepPreset) {
            // every width the user asks for; keepPreset is only used by the client adopting its own frame width
            this.widthSetByUser = true;
            this.fixedWidth = false;
        }
        const viewMax = this.getMaxWidth();
        if (beyondView) {
            this.beyondView = width > viewMax;
        }
        width = clamp(width, this.getMinWidth(), this.beyondView ? this.getMaxWidth(true) : viewMax);
        if (width <= viewMax) {
            this.beyondView = false;
        }
        if (!keepPreset) {
            this.presetIndex = undefined;
            this.presetWidth = undefined;
        }
        if (width === this.width) {
            if (wasAutoFull && !this.isAutoFullWidth()) {
                this.grid.onColumnWidthChanged(this);
            }
            return;
        }
        this.width = width;
        if (setPreferred) {
            for (const window of this.windows.iterator()) {
                window.client.preferredWidth = width;
            }
        }
        this.grid.onColumnWidthChanged(this);
    }
    setPresetIndex(index, widths) {
        this.presetIndex = index >= 0 && index < widths.length ? index : undefined;
        this.presetWidth = this.presetIndex === undefined ? undefined : widths[this.presetIndex];
    }
    getPresetIndex() {
        return this.fillsWidth() ? undefined : this.presetIndex;
    }
    // the width of the last preset; the client may have snapped to a smaller one
    getNominalWidth() {
        return this.getPresetIndex() !== undefined ? this.presetWidth : this.getWidth();
    }
    adjustWidth(widthDelta, setPreferred) {
        this.setWidth(this.width + widthDelta, setPreferred);
    }
    // the width as it is saved over a reload of the settings (or a restart of the script)
    captureWidth() {
        return {
            width: this.width,
            fixed: this.fixedWidth,
            setByUser: this.widthSetByUser,
            areaWidth: this.grid.desktop.tilingArea.width,
            gap: this.grid.config.gapsInnerHorizontal,
            beforeMaximize: this.widthBeforeMaximize,
            presetIndex: this.getPresetIndex(),
        };
    }
    restoreWidth(saved, keepPreset) {
        const area = this.grid.desktop.tilingArea.width;
        const gap = this.grid.config.gapsInnerHorizontal;
        // a share of the area stays a share (the same formula as when a column goes to an output of another size)
        // (a width that only came from the window's own size, never asked for, is a pixel width too)
        const proportional = saved.setByUser && !saved.fixed;
        const resolve = (width) => !proportional ? width : Math.round((width + saved.gap) / (saved.areaWidth + saved.gap) * (area + gap) - gap);
        // beyondView: a width step may have made the column wider than the screen, that must not be clamped back
        this.setWidth(resolve(saved.width), true, true, true);
        this.fixedWidth = saved.fixed;
        this.widthSetByUser = saved.setByUser;
        this.widthBeforeMaximize = saved.beforeMaximize === undefined ? undefined : resolve(saved.beforeMaximize);
        if (keepPreset && saved.presetIndex !== undefined) {
            this.presetIndex = saved.presetIndex;
            this.presetWidth = this.width;
        }
    }
    convertHeightsToAutoForConfig() {
        this.convertHeightsToAuto();
        this.resizeWindows();
    }
    updateWidth() {
        this.presetIndex = undefined;
        this.presetWidth = undefined;
        let minErr = Infinity;
        let closestPreferredWidth = this.width;
        for (const window of this.windows.iterator()) {
            const err = Math.abs(window.client.preferredWidth - this.width);
            if (err < minErr) {
                minErr = err;
                closestPreferredWidth = window.client.preferredWidth;
            }
        }
        this.setWidth(closestPreferredWidth, false, true);
    }
    // returns x position of left edge in grid space
    getLeft() {
        return this.gridX;
    }
    // returns x position of right edge in grid space
    getRight() {
        return this.gridX + this.getWidth();
    }
    onUserResizeWidth(startWidth, currentDelta, resizingLeftSide, neighbor) {
        const oldColumnWidth = this.getWidth();
        this.setWidth(startWidth + currentDelta, true);
        this.fixedWidth = true;
        const actualDelta = this.getWidth() - startWidth;
        let leftEdgeDeltaStep = resizingLeftSide ? oldColumnWidth - this.getWidth() : 0;
        if (neighbor !== undefined) {
            const oldNeighborWidth = neighbor.column.getWidth();
            neighbor.column.setWidth(neighbor.startWidth - actualDelta, true);
            if (resizingLeftSide) {
                leftEdgeDeltaStep -= neighbor.column.getWidth() - oldNeighborWidth;
            }
        }
        this.grid.desktop.adjustScroll(-leftEdgeDeltaStep, true);
        this.grid.desktop.recenterWhileResizing(this, this.grid.getLastFocusedColumn() === this);
    }
    // the pointer asks for `requested`: the column's windows get the new sizes now; returns the geometry the layout allows
    onUserResizeRequested(window, requested, previous, leftEdge) {
        const width = clamp(requested.width, this.getMinWidth(), this.getMaxWidth());
        this.userResizeTarget = { window: window, width: width, leftEdge: leftEdge };
        if (requested.height !== previous.height) {
            // like niri: the dragged window gets the height under the pointer, the rest shares what is left
            const top = requested.y !== previous.y;
            if (!(top && this.isTopWindow(window))) {
                this.setFixedHeight(window, requested.height, null);
            }
        }
        this.grid.desktop.onLayoutChanged();
        if (this.tabbed || window.height <= 0) {
            return requested;
        }
        const height = Math.min(requested.height, window.height);
        const clampedWidth = width; // never below the minimum either: a client that is told less keeps the smaller frame until release
        const y = requested.y !== previous.y ? requested.y + requested.height - height : requested.y;
        const x = leftEdge ? requested.x + requested.width - clampedWidth : requested.x;
        return Qt.rect(x, y, clampedWidth, height);
    }
    clearUserResizeTarget() {
        this.userResizeTarget = null;
    }
    isTopWindow(window) {
        return this.windows.getPrev(window) === null;
    }
    tradeWindowHeight(window, heightDelta, top) {
        const otherWindow = top ? this.windows.getPrev(window) : this.windows.getNext(window);
        if (otherWindow === null) {
            return;
        }
        heightDelta = Math.min(heightDelta, otherWindow.height - this.getMinWindowHeight(otherWindow));
        heightDelta = Math.max(heightDelta, this.getMinWindowHeight(window) - window.height);
        if (heightDelta === 0) {
            return;
        }
        window.height += heightDelta;
        otherWindow.height -= heightDelta;
        for (const other of this.windows.iterator()) {
            other.setAutoHeight(other.height);
        }
        this.grid.desktop.onLayoutChanged();
    }
    convertHeightsToAuto() {
        const windows = Array.from(this.windows.iterator());
        const sorted = windows.map(window => window.height).sort((a, b) => a - b);
        const median = sorted[Math.floor(sorted.length / 2)];
        for (const window of windows) {
            window.setAutoHeight(median > 0 ? window.height / median : 1);
        }
    }
    getMinWindowHeight(window) {
        return Math.max(1, window.client.getMinHeight());
    }
    setFixedHeight(window, height, presetIndex) {
        window.client.forgetLearnedHeight();
        if (window.fixedHeight === null) {
            this.convertHeightsToAuto();
        }
        const totalHeight = this.grid.desktop.tilingArea.height - (this.windows.length() - 1) * this.grid.config.gapsInnerVertical;
        let othersMin = 0;
        for (const other of this.windows.iterator()) {
            if (other !== window) {
                othersMin += this.getMinWindowHeight(other);
            }
        }
        const max = window.client.getMaxHeight();
        height = Math.min(height, Math.max(1, totalHeight - othersMin));
        if (max > 0) {
            height = Math.min(height, max);
        }
        height = Math.max(height, this.getMinWindowHeight(window), 1);
        window.fixedHeight = Math.round(height);
        window.presetHeightIndex = presetIndex;
        this.resizeWindows();
    }
    resetWindowHeight(window) {
        window.client.forgetLearnedHeight();
        if (this.tabbed) {
            for (const other of this.windows.iterator()) {
                other.setAutoHeight();
            }
        }
        else {
            window.setAutoHeight();
        }
        this.resizeWindows();
    }
    getHeightRatios() {
        const heights = Array.from(this.windows.iterator()).map(window => window.height);
        const total = heights.reduce((a, b) => a + b, 0);
        return heights.map(height => total > 0 ? height / total : 1 / heights.length);
    }
    setHeightRatios(ratios) {
        const nWindows = this.windows.length();
        if (ratios.length !== nWindows || nWindows < 2) {
            return;
        }
        let i = 0;
        for (const window of this.windows.iterator()) {
            window.setAutoHeight(ratios[i] * nWindows);
            i++;
        }
        this.resizeWindows();
    }
    isTabbed() {
        return this.tabbed;
    }
    setTabbed(tabbed) {
        if (tabbed === this.tabbed) {
            return;
        }
        this.tabbed = tabbed;
        this.grid.desktop.onLayoutChanged();
    }
    // like niri's update_tile_sizes: a window whose minimum height changed gets a new distribution
    minHeightsChanged() {
        const seen = this.minHeightsSeen;
        let i = 0;
        for (const window of this.windows.iterator()) {
            if (seen[i++] !== this.getMinWindowHeight(window)) {
                return true;
            }
        }
        return false;
    }
    refreshMinHeights() {
        if (this.minHeightsChanged()) {
            this.resizeWindows();
        }
    }
    // like niri's update_tile_sizes: fixed windows first, the rest shared by the weights of the auto windows
    resizeWindows() {
        const windows = Array.from(this.windows.iterator());
        const nWindows = windows.length;
        if (nWindows === 0) {
            return;
        }
        const totalHeight = this.grid.desktop.tilingArea.height - (nWindows - 1) * this.grid.config.gapsInnerVertical;
        const minHeights = windows.map(window => this.getMinWindowHeight(window));
        this.minHeightsSeen = minHeights;
        const heights = windows.map(() => null);
        let heightLeft = totalHeight;
        let weightLeft = 0;
        windows.forEach((window, i) => {
            // niri: a window with an exact height (minimum equals maximum) is a fixed one
            const clientMax = window.client.getMaxHeight();
            const exact = clientMax > 0 && minHeights[i] === clientMax;
            if (window.fixedHeight !== null || exact) {
                let fixed = Math.round(exact ? clientMax : window.fixedHeight);
                if (clientMax > 0) {
                    fixed = Math.min(fixed, clientMax);
                }
                if (nWindows > 1) {
                    let othersMin = 0;
                    minHeights.forEach((min, j) => othersMin += j === i ? 0 : min);
                    fixed = Math.min(fixed, Math.max(1, totalHeight - othersMin));
                }
                else {
                    fixed = Math.min(fixed, Math.max(1, totalHeight));
                }
                heights[i] = Math.max(fixed, minHeights[i]);
                heightLeft -= heights[i];
            }
            else {
                weightLeft += window.heightWeight;
            }
        });
        let again = true;
        while (again) {
            again = false;
            let weight = weightLeft;
            let left = heightLeft;
            for (let i = 0; i < nWindows; i++) {
                if (heights[i] !== null) {
                    continue;
                }
                const auto = weight > 0 ? left * windows[i].heightWeight / weight : left;
                if (minHeights[i] > auto) {
                    heights[i] = minHeights[i];
                    heightLeft -= minHeights[i];
                    weightLeft -= windows[i].heightWeight;
                    again = true;
                    break;
                }
                const rounded = Math.max(1, Math.round(auto));
                left -= rounded;
                weight -= windows[i].heightWeight;
            }
        }
        for (let i = 0; i < nWindows; i++) {
            if (heights[i] !== null) {
                continue;
            }
            const auto = weightLeft > 0 ? heightLeft * windows[i].heightWeight / weightLeft : heightLeft;
            const rounded = Math.max(1, Math.round(auto));
            heights[i] = rounded;
            heightLeft -= rounded;
            weightLeft -= windows[i].heightWeight;
        }
        windows.forEach((window, i) => window.height = heights[i]);
        this.grid.desktop.onLayoutChanged();
    }
    getFocusTaker() {
        if (this.focusTaker === null || !this.windows.contains(this.focusTaker)) {
            return null;
        }
        return this.focusTaker;
    }
    setFocusTaker(window) {
        if (this.windows.contains(window)) {
            this.focusTaker = window;
        }
    }
    getWindowToFocus() {
        return this.getFocusTaker() ?? this.windows.getFirst();
    }
    isFocused() {
        const lastFocusedWindow = this.grid.getLastFocusedWindow();
        if (lastFocusedWindow === null) {
            return false;
        }
        return lastFocusedWindow.column === this && lastFocusedWindow.isFocused();
    }
    arrange(x, visibleRange, forceOpaque) {
        if (this.grid.config.offScreenOpacity < 1.0 && !forceOpaque) {
            const opacity = Range.contains(visibleRange, this) || this.grid.isPinned(this) ? 1 : this.grid.config.offScreenOpacity;
            for (const window of this.windows.iterator()) {
                window.client.setBaseOpacity(opacity);
            }
        }
        const parked = this.isParked(visibleRange, forceOpaque);
        if (this.tabbed) {
            this.arrangeTabbed(x, parked);
            return;
        }
        let y = this.grid.desktop.tilingArea.y;
        const target = this.userResizeTarget;
        for (const window of this.windows.iterator()) {
            if (target !== null && window !== target.window) {
                // like niri, a tile narrower than the column starts at its left edge
                window.arrange(target.leftEdge ? x + this.getWidth() - target.width : x, y, target.width, window.height, parked);
            }
            else {
                window.arrange(x, y, this.getWidth(), window.height, parked);
            }
            y += window.height + this.grid.config.gapsInnerVertical;
        }
    }
    isParked(visibleRange, forceOpaque) {
        return !forceOpaque && this.grid.desktop.getParkOffset() !== null && !this.grid.isPinned(this) &&
            (this.getRight() <= visibleRange.getLeft() || this.getLeft() >= visibleRange.getRight());
    }
    arrangeTabbed(x, parked) {
        const area = this.grid.desktop.tilingArea;
        const width = this.getWidth();
        const extra = this.tabIndicatorExtra();
        const position = this.grid.config.tabIndicatorPosition;
        const toLeft = position === "left" ? extra : 0;
        const toTop = position === "top" ? extra : 0;
        const toWidth = position === "left" || position === "right" ? extra : 0;
        const toHeight = position === "top" || position === "bottom" ? extra : 0;
        for (const window of this.windows.iterator()) {
            window.arrange(x + toLeft, area.y + toTop, width - toWidth, area.height - toHeight, parked);
        }
        this.arrangeZ();
        this.grid.desktop.addTabIndicator(this.getTabIndicator(x + toLeft, area.y + toTop, width - toWidth, area.height - toHeight));
    }
    tabIndicatorExtra() {
        const config = this.grid.config;
        if (!config.tabIndicatorEnabled || !config.tabIndicatorPlaceWithinColumn || (config.tabIndicatorHideWhenSingleTab && this.windows.length() === 1)) {
            return 0;
        }
        return Math.max(0, Math.round(config.tabIndicatorWidth) + Math.round(config.tabIndicatorGap));
    }
    // niri's tab_rects for a column area with the indicator fully open, in screen coordinates
    static tabRects(config, count, x, y, width, height, progress = 1) {
        const round = (value) => Math.sign(value) * Math.round(Math.abs(value));
        const max1 = (value) => Math.max(1, round(value));
        const tabWidth = max1(config.tabIndicatorWidth);
        const gap = (config.tabIndicatorGap < 0 ? -1 : 1) * max1(Math.abs(config.tabIndicatorGap));
        const gapsBetweenShortest = max1(config.tabIndicatorGapsBetweenTabs);
        const position = config.tabIndicatorPosition;
        const side = position === "left" || position === "right" ? height : width;
        const minLength = round(side * clamp(config.tabIndicatorLength, 0, 2));
        const shortestLength = count * (1 + gapsBetweenShortest) - gapsBetweenShortest;
        const requested = Math.max(minLength, shortestLength);
        let perTab = (requested + gapsBetweenShortest) / count - gapsBetweenShortest;
        perTab *= progress;
        const gapsBetween = round(config.tabIndicatorGapsBetweenTabs * progress);
        const length = count * (perTab + gapsBetween) - gapsBetween;
        perTab = Math.max(1, Math.floor(perTab));
        const flooredLength = count * (perTab + gapsBetween) - gapsBetween;
        let onesLeft = Math.max(0, round(length - flooredLength));
        const a = -gap - tabWidth;
        const b = round((side - length) / 2);
        let lx;
        let ly;
        switch (position) {
            case "right":
                lx = width + gap;
                ly = b;
                break;
            case "top":
                lx = b;
                ly = a;
                break;
            case "bottom":
                lx = b;
                ly = height + gap;
                break;
            default:
                lx = a;
                ly = b;
                break;
        }
        lx += x;
        ly += y;
        const vertical = position === "left" || position === "right";
        const rects = [];
        for (let i = 0; i < count; i++) {
            let size = perTab;
            if (onesLeft > 0) {
                onesLeft--;
                size++;
            }
            rects.push({ x: lx, y: ly, width: vertical ? tabWidth : size, height: vertical ? size : tabWidth });
            if (vertical) {
                ly += size + gapsBetween;
            }
            else {
                lx += size + gapsBetween;
            }
        }
        return rects;
    }
    getTabIndicator(x, y, width, height) {
        const config = this.grid.config;
        const position = config.tabIndicatorPosition;
        const vertical = position === "left" || position === "right";
        const count = this.windows.length();
        const tabs = Column.tabRects(config, count, x, y, width, height);
        const left = Math.min(...tabs.map(tab => tab.x));
        const top = Math.min(...tabs.map(tab => tab.y));
        const right = Math.max(...tabs.map(tab => tab.x + tab.width));
        const bottom = Math.max(...tabs.map(tab => tab.y + tab.height));
        const active = this.getWindowToFocus();
        let activeIndex = 0;
        let i = 0;
        for (const window of this.windows.iterator()) {
            if (window === active) {
                activeIndex = i;
            }
            i++;
        }
        return {
            x: left,
            y: top,
            width: right - left,
            height: bottom - top,
            vertical: vertical,
            count: count,
            active: activeIndex,
            windows: Array.from(this.windows.iterator()).map(window => String(window.client.kwinClient.internalId)),
            tabs: tabs,
        };
    }
    // The windows from the lowest to the highest, in niri's render order (Column::tiles_in_render_order, front to back): the
    // active tile, then the tiles above it in column order, then the ones below it. Only the active tile's shadow falls on the others
    zOrder() {
        const windows = Array.from(this.windows.iterator());
        const active = this.getFocusTaker() ?? windows[0];
        if (active === undefined) {
            return [];
        }
        const index = windows.indexOf(active);
        const frontToBack = [active, ...windows.slice(0, index), ...windows.slice(index + 1)];
        return frontToBack.reverse();
    }
    arrangeZ() {
        for (const window of this.zOrder()) {
            window.raise();
        }
    }
    toggleTabbed() {
        this.tabbed = !this.tabbed;
        this.grid.desktop.onLayoutChanged();
    }
    onWindowAdded(window, bottom, after) {
        const widthBefore = this.getWidth();
        if (after !== undefined && after !== null) {
            this.windows.insertAfter(window, after);
        }
        else if (after === null || !bottom) {
            this.windows.insertStart(window);
        }
        else {
            this.windows.insertEnd(window);
        }
        window.setAutoHeight();
        if (!this.tabbed && this.windows.length() > 1) {
            // niri's add_tile_at: a column that gets another window leaves its maximized or full-screen mode
            for (const w of this.windows.iterator()) {
                w.leaveMaximizedAndFullScreen();
            }
        }
        if (this.width === 0) {
            this.setWidth(window.client.preferredWidth, false);
        }
        else {
            this.setWidth(this.width, false); // re-apply width constraints of the new window
        }
        this.resizeWindows();
        this.normalSizing = this.isNormalSizing();
        if (widthBefore > 0 && this.getWidth() !== widthBefore) {
            this.grid.onColumnWidthChanged(this);
        }
        if (window.isFocused()) {
            this.onWindowFocused(window);
        }
        this.grid.desktop.onLayoutChanged();
    }
    onWindowRemoved(window, passFocus) {
        const lastWindow = this.windows.length() === 1;
        const windowToFocus = this.getBelowWindow(window) ?? this.getAboveWindow(window);
        const widthBefore = this.getWidth();
        const overflowBefore = this.getOverflow();
        this.windows.remove(window);
        if (!lastWindow) {
            const normal = this.isNormalSizing();
            if (normal && !this.normalSizing) {
                this.grid.clearViewRestore(this);
            }
            this.normalSizing = normal;
        }
        if (window === this.focusTaker) {
            this.focusTaker = windowToFocus;
        }
        if (lastWindow) {
            console.assert(this.isEmpty());
            this.destroy(passFocus);
        }
        else {
            if (this.windows.length() === 1) {
                const remaining = this.getFirstWindow();
                if (remaining.fixedHeight === null) {
                    remaining.heightWeight = 1;
                }
            }
            this.resizeWindows();
            const overflow = this.getOverflow();
            if (this.getWidth() !== widthBefore || overflow[0] !== overflowBefore[0] || overflow[1] !== overflowBefore[1]) {
                this.grid.onColumnWidthChanged(this);
            }
            if (windowToFocus !== null) {
                switch (passFocus) {
                    case 1 /* FocusPassing.Type.Immediate */:
                        windowToFocus.focus();
                        this.grid.focusPasser.request(windowToFocus.client.kwinClient);
                        break;
                    case 2 /* FocusPassing.Type.OnUnfocus */:
                        this.grid.focusPasser.request(windowToFocus.client.kwinClient);
                        break;
                }
            }
        }
        this.grid.desktop.onLayoutChanged();
    }
    onWindowFocused(window) {
        this.grid.onColumnFocused(this, window);
        this.focusTaker = window;
        if (this.tabbed) {
            this.grid.desktop.forceArrange();
        }
    }
    restoreToTiled(focusedWindow) {
        const lastFocusedWindow = this.getFocusTaker();
        if (lastFocusedWindow !== null && lastFocusedWindow !== focusedWindow) {
            lastFocusedWindow.restoreToTiled();
        }
    }
    destroy(passFocus) {
        this.grid.onColumnRemoved(this, passFocus);
    }
}
Column.minWidth = 40;
Column.maxWidthBeyondView = 4;
Column.minHeight = 40;
class Desktop {
    constructor(kwinDesktop, pinManager, getProfile, outputName, getScreen, getOutputCount, focusPasser) {
        this.kwinDesktop = kwinDesktop;
        this.pinManager = pinManager;
        this.getProfile = getProfile;
        this.outputName = outputName;
        this.getScreen = getScreen;
        this.getOutputCount = getOutputCount;
        this.tabIndicators = [];
        this.gestureVelocity = new VelocityTracker(100, 120);
        this.gestureMaxAmount = 0;
        this.gestureRight = true;
        this.gestureRaw = false;
        this.gestureRawPointer = false;
        this.gestureRawPos = 0;
        this.gestureTargetColumn = null;
        this.gestureRawHistory = [];
        this.margins = "";
        this.pinInset = "0,0";
        this.screenChangedAt = -Infinity;
        this.parkTop = null;
        this.parkUnit = 0;
        this.parkRow = 0;
        this.scrollX = 0;
        this.gestureScrollXInitial = null;
        this.dirty = true;
        this.dirtyScroll = true;
        this.dirtyPins = true;
        this.grid = new Grid(this, focusPasser);
        this.clientArea = Desktop.getClientArea(this.getScreen(), kwinDesktop);
        this.fullScreenArea = Desktop.getFullScreenArea(this.getScreen(), kwinDesktop);
        const config = this.config;
        this.margins = [config.marginTop, config.marginBottom, config.marginLeft, config.marginRight].join();
        this.tilingArea = Desktop.getTilingArea(this.clientArea, kwinDesktop, pinManager, config, [0, 0]);
    }
    get profile() {
        return this.getProfile(this);
    }
    get config() {
        return this.getProfile(this).desktop;
    }
    onScreenChanged() {
        this.screenChangedAt = Date.now();
    }
    isScreenSettling() {
        return Date.now() - this.screenChangedAt < 3000;
    }
    isAreaStale() {
        return this.kwinDesktop === currentDesktopOn(this.getScreen()) && !rectEquals(Desktop.getClientArea(this.getScreen(), this.kwinDesktop), this.clientArea);
    }
    updateArea() {
        const newClientArea = Desktop.getClientArea(this.getScreen(), this.kwinDesktop);
        const config = this.config;
        const margins = [config.marginTop, config.marginBottom, config.marginLeft, config.marginRight].join();
        this.grid.onPinnedWidthChanged();
        const inset = this.grid.getPinInset();
        const insetKey = inset.join();
        if (rectEquals(newClientArea, this.clientArea) && !this.dirtyPins && margins === this.margins && insetKey === this.pinInset) {
            return;
        }
        this.margins = margins;
        this.pinInset = insetKey;
        this.clientArea = newClientArea;
        this.fullScreenArea = Desktop.getFullScreenArea(this.getScreen(), this.kwinDesktop);
        this.tilingArea = Desktop.getTilingArea(newClientArea, this.kwinDesktop, this.pinManager, this.config, inset);
        this.dirty = true;
        this.dirtyScroll = true;
        this.dirtyPins = false;
        this.grid.onScreenSizeChanged();
        this.autoAdjustScroll();
    }
    static getClientArea(screen, kwinDesktop) {
        return Workspace.clientArea(0 /* ClientAreaOption.PlacementArea */, screen, kwinDesktop);
    }
    static getFullScreenArea(screen, kwinDesktop) {
        return Workspace.clientArea(4 /* ClientAreaOption.FullScreenArea */, screen, kwinDesktop);
    }
    static getTilingArea(clientArea, kwinDesktop, pinManager, config, inset) {
        const availableSpace = pinManager.getAvailableSpace(kwinDesktop, clientArea);
        const top = availableSpace.top + config.marginTop;
        const bottom = availableSpace.bottom - config.marginBottom;
        let left = availableSpace.left + config.marginLeft;
        let right = availableSpace.right - config.marginRight;
        // a pinned column as wide as the screen (or a screen that shrank under it) must not leave the others without a strip
        const taken = Math.min(inset[0] + inset[1], Math.max(0, Math.floor((right - left) * 2 / 3)));
        const share = inset[0] + inset[1] > 0 ? taken / (inset[0] + inset[1]) : 0;
        left += Math.floor(inset[0] * share);
        right -= Math.floor(inset[1] * share);
        return Qt.rect(left, top, 
        // a wide pinned column must not leave the rest a negative width
        Math.max(right - left, 1), bottom - top);
    }
    scrollIntoView(range) {
        const left = range.getLeft();
        const right = range.getRight();
        const initialVisibleRange = this.getCurrentVisibleRange();
        // niri's compute_new_view_offset: a column that is not narrower than the view is always left-aligned
        if (this.tilingArea.width <= range.getWidth()) {
            this.setScroll(left, true);
            return;
        }
        let targetScrollX;
        if (left < initialVisibleRange.getLeft()) {
            targetScrollX = left;
        }
        else if (right > initialVisibleRange.getRight()) {
            targetScrollX = right - this.tilingArea.width;
        }
        else if (this.keepsViewOffset()) {
            // niri's compute_new_view_offset: a column that is fully in view leaves the view as it is, wherever the user put it
            // (center-visible-columns leaves it beyond the ends of the strip, which the clamp would undo)
            this.dirtyScroll = false;
            return;
        }
        else {
            targetScrollX = initialVisibleRange.getLeft();
        }
        this.setScroll(targetScrollX, false);
    }
    isCenteringFocusedColumn() {
        return this.config.scroller instanceof CenteredScroller ||
            (this.config.alwaysCenterSingleColumn && this.grid.getFirstColumn() === this.grid.getLastColumn());
    }
    // niri leaves the view offset alone unless the focused column is centered
    keepsViewOffset() {
        const clamper = this.config.clamper;
        return !this.isCenteringFocusedColumn() && clamper instanceof EdgeClamper && !clamper.centerWhenFits;
    }
    // niri's compute_new_view_offset
    fitColumnInView(column) {
        const view = this.getCurrentVisibleRange();
        if (this.tilingArea.width <= column.getWidth()) {
            this.setScroll(column.getLeft(), true);
        }
        else if (column.getLeft() < view.getLeft() || column.getRight() > view.getRight()) {
            const toLeft = Math.abs(view.getLeft() - column.getLeft());
            const toRight = Math.abs(view.getRight() - column.getRight());
            this.setScroll(toLeft <= toRight ? column.getLeft() : column.getRight() - this.tilingArea.width, true);
        }
    }
    scrollCenterRange(range) {
        const scrollAmount = Range.minus(range, this.getCurrentVisibleRange());
        this.adjustScroll(scrollAmount, true);
    }
    // niri's compute_new_view_offset_centered: a column that is not narrower than the view is left-aligned instead
    scrollCenterColumn(column) {
        if (this.tilingArea.width <= column.getWidth()) {
            this.fitColumnInView(column);
        }
        else {
            this.scrollCenterRange(column);
        }
    }
    scrollCenterVisible(focusedColumn) {
        const columnRange = new Desktop.ColumnRange(focusedColumn);
        const visibleRange = this.getCurrentVisibleRange();
        columnRange.addNeighbors(visibleRange, this.grid.config.gapsInnerHorizontal);
        this.scrollCenterRange(columnRange);
    }
    centersFocusedColumn() {
        return this.config.scroller instanceof CenteredScroller || this.config.scroller instanceof GroupedScroller;
    }
    autoAdjustScroll(force = false) {
        const focusedColumn = this.grid.getLastFocusedColumn();
        if (focusedColumn === null || focusedColumn.grid !== this.grid) {
            return;
        }
        this.scrollToColumn(focusedColumn, force);
        this.recenterLoneColumn();
    }
    // niri: a lone column stays centered whatever happened to the view before
    recenterLoneColumn() {
        if (this.config.alwaysCenterSingleColumn && this.grid.getFirstColumn() !== null && this.grid.getFirstColumn() === this.grid.getLastColumn()) {
            this.setScroll(this.scrollX, false);
            return;
        }
        const clamper = this.config.clamper;
        if ((clamper instanceof CenterClamper || (clamper instanceof EdgeClamper && clamper.centerWhenFits)) &&
            this.grid.getFirstColumn() !== null && this.grid.getWidth() <= this.tilingArea.width) {
            this.setScroll(Math.round((this.grid.getWidth() - this.tilingArea.width) / 2), false);
        }
    }
    // while the user resizes a column the view keeps it centered only when niri would; the focused column is brought
    // into view on release
    // niri doubles the pointer's travel then, so the edge being dragged stays under the pointer
    centersWhileResizing(column, focused) {
        return this.centersGrid() || (focused && this.isCenteringFocusedColumn());
    }
    centersGrid() {
        const clamper = this.config.clamper;
        return (clamper instanceof CenterClamper || (clamper instanceof EdgeClamper && clamper.centerWhenFits)) && this.grid.getWidth() <= this.tilingArea.width;
    }
    recenterWhileResizing(column, focused) {
        if (this.centersGrid()) {
            this.setScroll(Math.round((this.grid.getWidth() - this.tilingArea.width) / 2), true);
        }
        else if (focused && this.isCenteringFocusedColumn()) {
            if (column.getWidth() < this.tilingArea.width) {
                this.setScroll(Math.round(column.getLeft() - (this.tilingArea.width - column.getWidth()) / 2), true);
            }
            else {
                this.scrollToColumn(column, true);
            }
        }
    }
    scrollToColumn(column, force, previous = null) {
        if (this.grid.isPinned(column)) {
            // nothing to scroll to, but the view must still fit the narrower area
            this.setScroll(this.scrollX, false);
            return;
        }
        if (force || this.dirtyScroll || this.config.scroller.alwaysScroll === true || !Range.contains(this.getCurrentVisibleRange(), column)) {
            this.config.scroller.scrollToColumn(this, column, previous);
        }
    }
    getVisibleRange(scrollX) {
        return Range.create(scrollX, this.tilingArea.width);
    }
    getWorkingWidth() {
        return this.tilingArea.width + this.config.marginLeft + this.config.marginRight;
    }
    getWorkingLeft() {
        return this.tilingArea.x - this.config.marginLeft;
    }
    getCurrentVisibleRange() {
        return this.getVisibleRange(this.scrollX);
    }
    clampScrollX(x) {
        if (this.config.alwaysCenterSingleColumn) {
            const column = this.grid.getFirstColumn();
            if (column !== null && column === this.grid.getLastColumn()) {
                return Math.round(column.getLeft() - (this.tilingArea.width - column.getWidth()) / 2);
            }
        }
        return this.config.clamper.clampScrollX(this, x);
    }
    setScroll(x, force) {
        const oldScrollX = this.scrollX;
        this.scrollX = force ? x : this.clampScrollX(x);
        if (this.scrollX !== oldScrollX) {
            this.onLayoutChanged();
        }
        this.dirtyScroll = false;
    }
    adjustScroll(dx, force) {
        this.setScroll(this.scrollX + dx, force);
    }
    gestureScroll(amount, now) {
        if (!this.config.gestureScroll) {
            return;
        }
        if (this.gestureScrollXInitial === null) {
            this.gestureScrollXInitial = this.scrollX;
            this.gestureVelocity.reset();
            this.gestureMaxAmount = 0;
        }
        this.gestureMaxAmount = Math.max(this.gestureMaxAmount, Math.abs(amount));
        if (this.config.gestureScrollInvert) {
            amount = -amount;
        }
        this.setScroll(this.gestureScrollXInitial + this.config.gestureScrollStep * amount, true);
        this.gestureVelocity.add(now, this.scrollX);
    }
    // niri's view_offset_gesture_update for a touchpad: working_width / 1200 per unit of finger travel, no cap
    gestureRawUpdate(delta, time, startOffset = 0, pointer = false) {
        if (!this.config.gestureScroll) {
            return;
        }
        if (this.gestureScrollXInitial === null) {
            this.gestureScrollXInitial = this.scrollX + startOffset;
            this.gestureRaw = true;
            this.gestureRawPointer = pointer;
            this.gestureTargetColumn = null;
            this.gestureRawPos = 0;
            this.gestureRawHistory = [];
        }
        this.gestureRawPos += delta;
        this.gestureRawHistory.push({ delta: delta, time: time });
        while (this.gestureRawHistory.length > 1 && time > this.gestureRawHistory[0].time + Desktop.RAW_HISTORY_MS) {
            this.gestureRawHistory.shift();
        }
        this.setScroll(this.gestureScrollXInitial + this.getRawScale() * this.gestureRawPos, true);
    }
    getRawVisual() {
        const ids = [];
        for (const column of this.grid.getColumns()) {
            for (const window of column.getWindows()) {
                ids.push(String(window.client.kwinClient.internalId));
            }
        }
        // park: how far below its place a parked window is, which kiri_swipe takes off to paint it in view
        return { scale: this.getRawScale(), ids: ids, park: this.getParkOffset(), x0: this.gestureScrollXInitial };
    }
    getRawScale() {
        if (this.gestureRawPointer) {
            return 1;
        }
        return (this.config.gestureScrollInvert ? -1 : 1) * this.getWorkingWidth() / Desktop.RAW_WORKING_AREA_MOVEMENT;
    }
    // niri's view_offset_gesture_end: project the release velocity, pick the closest snapping point
    getRawRelease() {
        const history = this.gestureRawHistory;
        let velocity = 0;
        if (history.length > 1 && history[history.length - 1].time > history[0].time) {
            const total = history.reduce((sum, e) => sum + e.delta, 0);
            velocity = total / ((history[history.length - 1].time - history[0].time) / 1000);
        }
        const scale = this.getRawScale();
        const viewVelocity = velocity * scale;
        const projected = -viewVelocity / (1000 * Math.log(Desktop.RAW_DECELERATION));
        this.gestureRight = projected >= 0;
        const marginLeft = this.config.marginLeft;
        const columns = this.grid.getScrollingColumns();
        const result = NiriSnap.choose({
            columns: columns.map(c => ({ x: c.getLeft(), width: c.getWidth() })),
            viewWidth: this.getWorkingWidth(),
            gaps: marginLeft,
            center: this.isCenteringFocusedColumn() ? "always" : this.config.scroller instanceof OnOverflowScroller ? "on-overflow" : "never",
            currentView: this.scrollX - marginLeft,
            targetView: this.scrollX - marginLeft + projected,
        });
        if (result === null) {
            return { from: this.scrollX, to: this.scrollX, velocity: 0 };
        }
        this.gestureTargetColumn = columns[result.column];
        let to = result.view + marginLeft;
        if (this.centersGridWhenFits()) {
            to = this.clampScrollX(to);
        }
        return { from: this.scrollX, to: to, velocity: to !== result.view + marginLeft || result.retargeted ? 0 : viewVelocity };
    }
    centersGridWhenFits() {
        const clamper = this.config.clamper;
        return clamper instanceof EdgeClamper && clamper.centerWhenFits && this.grid.getWidth() <= this.tilingArea.width;
    }
    isRawGesture() {
        return this.gestureRaw && this.gestureScrollXInitial !== null;
    }
    isGestureScrolling() {
        return this.gestureScrollXInitial !== null;
    }
    getGestureSettleTarget(now) {
        if (this.gestureRaw) {
            return this.getRawRelease().to;
        }
        const candidates = [this.clampScrollX(-Infinity), this.clampScrollX(Infinity)];
        for (const column of this.grid.getColumns()) {
            candidates.push(this.clampScrollX(column.getLeft()));
            candidates.push(this.clampScrollX(column.getRight() - this.tilingArea.width));
        }
        const velocity = this.gestureVelocity.getVelocity(now);
        const moved = this.gestureScrollXInitial === null ? 0 : this.scrollX - this.gestureScrollXInitial;
        this.gestureRight = velocity !== 0 ? velocity > 0 : moved >= 0;
        return pickSnapTarget(candidates, this.scrollX, velocity, Desktop.GESTURE_PROJECTION_MS);
    }
    // the swipe loses the view to something else (see World.cutGestureByFocus): it stays where that put it
    gestureAbortRaw() {
        this.gestureScrollXInitial = null;
        this.gestureRaw = false;
        this.gestureTargetColumn = null;
    }
    gestureScrollAbortIfAccidental() {
        if (this.gestureRaw || this.gestureScrollXInitial === null || this.gestureMaxAmount >= Desktop.GESTURE_MIN_PROGRESS) {
            return false;
        }
        this.setScroll(this.gestureScrollXInitial, false);
        this.gestureScrollXInitial = null;
        return true;
    }
    getScrollX() {
        return this.scrollX;
    }
    // niri: after a swipe the furthest column in its direction that is fully on screen gets the focus
    gestureScrollFinish(focusedWindow, focusedUntiled = false, mayFocus = true) {
        if (this.gestureScrollXInitial === null) {
            return;
        }
        this.gestureScrollXInitial = null;
        this.gestureRaw = false;
        const visibleRange = this.getCurrentVisibleRange();
        const targetColumn = this.gestureTargetColumn;
        this.gestureTargetColumn = null;
        const focusTargetColumn = targetColumn !== null && targetColumn.grid === this.grid ? targetColumn : this.gestureRight ?
            this.grid.getRightmostVisibleColumn(visibleRange) :
            this.grid.getLeftmostVisibleColumn(visibleRange);
        if (focusTargetColumn === null || !mayFocus) {
            return;
        }
        if (focusedUntiled || focusedWindow === null || focusedWindow.column !== focusTargetColumn) {
            focusTargetColumn.getWindowToFocus().focus(false);
        }
    }
    getParkOffset() {
        // measured from the output's top, not the tiling area's: a full-screen or maximized window starts above the tiling
        // area and would otherwise stay partly on the screens, where the effects don't take it for parked
        return this.parkTop === null ? null : this.parkTop - this.fullScreenArea.y;
    }
    // How far a parked window of this width, whose place in the strip is x, is moved from that place. A parked window that
    // kept its x would sit below a neighbouring output, and KWin and Plasma's task manager take a window that is on no
    // screen for one of the nearest: the column showed up in the neighbour's task manager. So it is moved sideways by
    // whole steps (the narrowest output's width) until its centre is below its own output. The effects have to paint it
    // from its place in the strip, and a message could arrive after the geometry, so the number of steps is in the
    // geometry itself: every step count has its own row below the screens (parkShift in the effects' KiriPark.h undoes it).
    getParkShift(x, width) {
        const park = this.getParkOffset();
        if (park === null) {
            return [0, 0];
        }
        const steps = this.parkUnit > 0 ? Math.floor((x + width / 2 - this.fullScreenArea.x) / this.parkUnit) : 0;
        const row = steps >= 0 ? 2 * steps : -2 * steps - 1;
        return [-steps * this.parkUnit, park + row * this.parkRow];
    }
    updateParking() {
        const all = this.getOutputCount() > 1 ? Workspace.clientArea(6 /* ClientAreaOption.FullArea */, this.getScreen(), this.kwinDesktop) : null;
        const parkTop = all !== null ? rectBottom(all) : null;
        const parkRow = all !== null ? Math.round(all.height) : 0;
        const parkUnit = all !== null ? Math.round(Math.min(...Workspace.screens.map(screen => Desktop.getFullScreenArea(screen, this.kwinDesktop).width))) : 0;
        if (parkTop !== this.parkTop || parkRow !== this.parkRow || parkUnit !== this.parkUnit) {
            this.parkTop = parkTop;
            this.parkRow = parkRow;
            this.parkUnit = parkUnit;
            this.dirty = true;
        }
    }
    arrange() {
        // TODO (optimization): only arrange visible windows
        this.updateArea();
        this.updateParking();
        this.grid.refreshMinHeights();
        if (this.dirty) {
            this.tabIndicators = [];
            this.grid.arrange(this.tilingArea.x - this.scrollX, this.getCurrentVisibleRange());
            this.dirty = false;
        }
        publishTabIndicators(this, this.tabIndicators);
    }
    // on screen now: the desktop its output shows
    isShown() {
        return this.kwinDesktop === currentDesktopOn(this.getScreen());
    }
    addTabIndicator(indicator) {
        this.tabIndicators.push(indicator);
    }
    forceArrange() {
        this.dirty = true;
    }
    onLayoutChanged() {
        this.dirty = true;
        this.dirtyScroll = true;
    }
    onPinsChanged() {
        this.dirty = true;
        this.dirtyScroll = true;
        this.dirtyPins = true;
    }
    destroy() {
        publishTabIndicators(this, []);
        this.grid.destroy();
    }
}
Desktop.GESTURE_PROJECTION_MS = 333;
// KWin starts a horizontal handler on the first units of every swipe; less than 0.05 progress is not a swipe
Desktop.GESTURE_MIN_PROGRESS = 0.05;
Desktop.RAW_HISTORY_MS = 150;
Desktop.RAW_DECELERATION = 0.997;
Desktop.RAW_WORKING_AREA_MOVEMENT = 1200;
(function (Desktop) {
    class ColumnRange {
        constructor(initialColumn) {
            this.left = initialColumn;
            this.right = initialColumn;
            this.width = initialColumn.getWidth();
        }
        addNeighbors(visibleRange, gap) {
            const grid = this.left.grid;
            const columnRange = this;
            function canFit(column) {
                return columnRange.width + gap + column.getWidth() <= visibleRange.getWidth();
            }
            function isUsable(column) {
                return column !== null && canFit(column);
            }
            let leftColumn = grid.getLeftColumn(this.left);
            let rightColumn = grid.getRightColumn(this.right);
            function checkColumns() {
                if (!isUsable(leftColumn)) {
                    leftColumn = null;
                }
                if (!isUsable(rightColumn)) {
                    rightColumn = null;
                }
            }
            checkColumns();
            const visibleCenter = visibleRange.getLeft() + visibleRange.getWidth() / 2;
            while (leftColumn !== null || rightColumn !== null) {
                const leftToCenter = leftColumn === null ? Infinity : Math.abs(leftColumn.getLeft() - visibleCenter);
                const rightToCenter = rightColumn === null ? Infinity : Math.abs(rightColumn.getRight() - visibleCenter);
                if (leftToCenter < rightToCenter) {
                    this.addLeft(leftColumn, gap);
                    leftColumn = grid.getLeftColumn(leftColumn);
                }
                else {
                    this.addRight(rightColumn, gap);
                    rightColumn = grid.getRightColumn(rightColumn);
                }
                checkColumns();
            }
        }
        addLeft(column, gap) {
            this.left = column;
            this.width += column.getWidth() + gap;
        }
        addRight(column, gap) {
            this.right = column;
            this.width += column.getWidth() + gap;
        }
        getLeft() {
            return this.left.getLeft();
        }
        getRight() {
            return this.right.getRight();
        }
        getWidth() {
            return this.width;
        }
    }
    Desktop.ColumnRange = ColumnRange;
})(Desktop || (Desktop = {}));
class Grid {
    get config() {
        return this.desktop.profile.layout;
    }
    constructor(desktop, focusPasser) {
        // niri's activate_prev_column_on_removal
        this.opened = null;
        this.returnTo = null;
        // niri's view_offset_to_restore: kept while the active column is full-screen or maximized, dropped when the column
        // changes or moves
        this.viewRestore = null;
        this.focusMemo = null;
        // one column held at the left or right edge while the rest scrolls; it stays first or last in the list
        this.pinned = null;
        this.userResized = false;
        this.desktop = desktop;
        this.focusPasser = focusPasser;
        this.columns = new LinkedList();
        this.lastFocusedColumn = null;
        this.previousFocusedColumn = null;
        this.width = 0;
        this.userResize = false;
        this.userResizeFinishedDelayer = new Delayer(50, () => {
            // this delay prevents windows' contents from freezing after resizing
            this.desktop.onLayoutChanged();
            const focused = this.getLastFocusedColumn();
            const resized = this.userResized;
            this.userResized = false;
            if (focused !== null && resized) {
                this.desktop.recenterWhileResizing(focused, true);
                // niri's interactive_resize_end: the view moves only to bring the column into view
                if (!Range.contains(this.desktop.getCurrentVisibleRange(), focused)) {
                    this.desktop.autoAdjustScroll();
                }
            }
            else {
                this.desktop.autoAdjustScroll();
            }
            this.desktop.arrange();
        });
    }
    getNaturalLeft(column) {
        const left = this.columns.getPrev(column);
        return left === null || this.isStartPin(left) ? 0 : left.getRight() + left.getOverflow()[1] + this.config.gapsInnerHorizontal;
    }
    onColumnSizingLeftNormal(column, scrollX) {
        if (column === this.getLastFocusedColumn()) {
            this.viewRestore = { column: column, offset: scrollX - this.getNaturalLeft(column) };
        }
    }
    // `column` is back to its normal size: niri puts the view back unless the user is resizing or swiping
    onColumnSizingBecameNormal(column) {
        if (column !== this.getLastFocusedColumn()) {
            return;
        }
        const restore = this.viewRestore;
        this.viewRestore = null;
        if (restore === null || restore.column !== column || this.userResize || this.desktop.isGestureScrolling()) {
            return;
        }
        this.desktop.setScroll(this.getNaturalLeft(column) + restore.offset, false);
        this.desktop.scrollToColumn(column, false);
    }
    clearViewRestore(column) {
        if (column === undefined || (this.viewRestore !== null && this.viewRestore.column === column)) {
            this.viewRestore = null;
        }
    }
    getViewRestoreOffset(column) {
        return this.viewRestore !== null && this.viewRestore.column === column ? this.viewRestore.offset : null;
    }
    setViewRestoreOffset(column, offset) {
        if (column === this.getLastFocusedColumn()) {
            this.viewRestore = { column: column, offset: offset };
        }
    }
    getScrollBeforeFocusLeft(column) {
        const memo = this.focusMemo;
        return memo !== null && memo.from === column && Date.now() - memo.time < 200 ? memo.scrollX : null;
    }
    moveColumn(column, leftColumn) {
        if (column === leftColumn) {
            return;
        }
        this.viewRestore = null;
        if (this.pinned !== null && column === this.pinned.column) {
            this.pinned = null;
        }
        leftColumn = this.keepOffPin(leftColumn);
        if (column === leftColumn) {
            return;
        }
        const movedLeft = leftColumn === null ? true : column.isToTheRightOf(leftColumn);
        const firstMovedColumn = movedLeft ? column : this.getRightColumn(column);
        this.columns.move(column, leftColumn);
        this.columnsSetX(firstMovedColumn);
        this.desktop.onLayoutChanged();
        this.desktop.autoAdjustScroll();
    }
    moveColumnLeft(column) {
        if (this.pinned !== null) {
            if (column === this.pinned.column) {
                this.pinned = null;
            }
            else if (this.isStartPin(this.columns.getPrev(column))) {
                return;
            }
        }
        this.viewRestore = null;
        this.columns.moveBack(column);
        this.columnsSetX(column);
        this.desktop.onLayoutChanged();
        this.desktop.autoAdjustScroll();
    }
    moveColumnRight(column) {
        const rightColumn = this.columns.getNext(column);
        if (rightColumn === null) {
            return;
        }
        if (this.pinned !== null) {
            if (column === this.pinned.column) {
                this.pinned = null;
            }
            else if (rightColumn === this.pinned.column && this.pinned.end) {
                return;
            }
        }
        this.moveColumnLeft(rightColumn);
    }
    // the scrolling part: a pinned column is not counted
    getWidth() {
        return this.width;
    }
    isStartPin(column) {
        return column !== null && this.pinned !== null && !this.pinned.end && this.pinned.column === column;
    }
    isPinned(column) {
        return this.pinned !== null && this.pinned.column === column;
    }
    getPinnedColumn() {
        return this.pinned === null ? null : this.pinned.column;
    }
    // how much of the desktop's width the pinned column takes on the left and on the right
    getPinInset() {
        if (this.pinned === null) {
            return [0, 0];
        }
        const taken = this.pinned.column.getWidth() + this.config.gapsInnerHorizontal;
        return this.pinned.end ? [0, taken] : [taken, 0];
    }
    // a column that is put beside the pinned one must not end up outside it
    keepOffPin(leftColumn) {
        if (this.pinned === null) {
            return leftColumn;
        }
        if (this.pinned.end && leftColumn === this.pinned.column) {
            return this.columns.getPrev(leftColumn);
        }
        if (!this.pinned.end && leftColumn === null) {
            return this.pinned.column;
        }
        return leftColumn;
    }
    // Pins the column to the left or right edge, or lets it go when it is pinned there already.
    togglePin(column, end) {
        if (!this.hasColumn(column)) {
            return;
        }
        if (this.pinned !== null && this.pinned.column === column && this.pinned.end === end) {
            this.pinned = null;
        }
        else {
            if (this.columns.length() < 2) {
                return;
            }
            this.pinned = null;
            if (end ? this.columns.getLast() !== column : this.columns.getFirst() !== column) {
                this.columns.move(column, end ? this.columns.getLast() : null);
            }
            this.pinned = { column: column, end: end };
        }
        this.viewRestore = null;
        this.columnsSetX(this.columns.getFirst());
        this.desktop.onLayoutChanged();
        this.desktop.autoAdjustScroll();
    }
    onPinnedWidthChanged() {
        if (this.pinned === null) {
            return;
        }
        this.columnsSetX(this.columns.getFirst());
    }
    isUserResizing() {
        return this.userResize;
    }
    hasColumn(column) {
        return column.grid === this && this.columns.contains(column);
    }
    getLeftColumn(column) {
        return this.columns.getPrev(column);
    }
    getRightColumn(column) {
        return this.columns.getNext(column);
    }
    getColumns() {
        return Array.from(this.columns.iterator());
    }
    getFirstColumn() {
        return this.columns.getFirst();
    }
    getLastColumn() {
        return this.columns.getLast();
    }
    // first and last column of the scrolling part, the pinned one left out
    getFirstScrollingColumn() {
        const first = this.columns.getFirst();
        return this.isStartPin(first) ? this.columns.getNext(first) : first;
    }
    getLastScrollingColumn() {
        const last = this.columns.getLast();
        return last !== null && this.pinned !== null && this.pinned.end && this.pinned.column === last ? this.columns.getPrev(last) : last;
    }
    getScrollingColumns() {
        const pin = this.getPinnedColumn();
        return this.getColumns().filter(c => c !== pin);
    }
    getColumnAtIndex(i) {
        return this.columns.getItemAtIndex(i);
    }
    getLastFocusedColumn() {
        if (this.lastFocusedColumn === null || this.lastFocusedColumn.grid !== this) {
            return null;
        }
        return this.lastFocusedColumn;
    }
    // niri's focus-column-left/right-under-mouse on a desktop that is not the active one: only its active column changes
    setActiveColumn(column) {
        if (column.grid === this && column !== this.lastFocusedColumn) {
            this.previousFocusedColumn = this.lastFocusedColumn;
            this.lastFocusedColumn = column;
        }
    }
    getPreviousFocusedColumn() {
        if (this.previousFocusedColumn === null || !this.hasColumn(this.previousFocusedColumn)) {
            return null;
        }
        return this.previousFocusedColumn;
    }
    getLastFocusedWindow() {
        const lastFocusedColumn = this.getLastFocusedColumn();
        if (lastFocusedColumn === null) {
            return null;
        }
        return lastFocusedColumn.getFocusTaker();
    }
    columnsSetX(firstMovedColumn) {
        const pin = this.pinned === null ? null : this.pinned.column;
        let lastUnmovedColumn = firstMovedColumn === null ? this.columns.getLast() : this.columns.getPrev(firstMovedColumn);
        if (lastUnmovedColumn !== null && lastUnmovedColumn === pin) {
            lastUnmovedColumn = this.isStartPin(pin) ? null : this.columns.getPrev(pin);
        }
        let x = lastUnmovedColumn === null ? 0 : lastUnmovedColumn.getRight() + lastUnmovedColumn.getOverflow()[1] + this.config.gapsInnerHorizontal;
        if (firstMovedColumn !== null) {
            for (const column of this.columns.iteratorFrom(firstMovedColumn)) {
                if (column === pin) {
                    continue;
                }
                const [overflowLeft, overflowRight] = column.getOverflow();
                column.gridX = x + overflowLeft;
                x = column.getRight() + overflowRight + this.config.gapsInnerHorizontal;
            }
        }
        this.width = x - this.config.gapsInnerHorizontal;
        if (this.pinned !== null) {
            const gap = this.config.gapsInnerHorizontal;
            this.pinned.column.gridX = this.pinned.end ? this.width + gap : -(this.pinned.column.getWidth() + gap);
        }
    }
    getLeftmostVisibleColumn(visibleRange) {
        for (const column of this.columns.iterator()) {
            if (Range.contains(visibleRange, column)) {
                return column;
            }
        }
        return null;
    }
    getRightmostVisibleColumn(visibleRange) {
        let last = null;
        for (const column of this.columns.iterator()) {
            if (Range.contains(visibleRange, column)) {
                last = column;
            }
            else if (last !== null) {
                break;
            }
        }
        return last;
    }
    *getVisibleColumns(visibleRange) {
        for (const column of this.columns.iterator()) {
            if (Range.contains(visibleRange, column)) {
                yield column;
            }
        }
    }
    minHeightsChanged() {
        for (const column of this.columns.iterator()) {
            if (column.minHeightsChanged()) {
                return true;
            }
        }
        return false;
    }
    refreshMinHeights() {
        for (const column of this.columns.iterator()) {
            column.refreshMinHeights();
        }
    }
    arrange(x, visibleRange) {
        const area = this.desktop.tilingArea;
        const gap = this.config.gapsInnerHorizontal;
        for (const column of this.columns.iterator()) {
            if (this.pinned !== null && column === this.pinned.column) {
                // fixed at its edge, whatever the scroll is
                column.arrange(this.pinned.end ? area.x + area.width + gap : area.x - gap - column.getWidth(), visibleRange, this.userResize);
            }
            else {
                column.arrange(x + column.gridX, visibleRange, this.userResize);
            }
        }
        const focusedWindow = this.getLastFocusedWindow();
        if (focusedWindow !== null) {
            focusedWindow.client.ensureTransientsVisible(this.desktop.clientArea);
        }
        this.arrangeZ();
    }
    // The tiled windows stacked like niri draws them (ScrollingSpace::render, front to back): the active column, then the
    // columns before it, then the ones after it; inside a column see Column.zOrder. Windows are raised only when the
    // order is not right already, so a focus change that KWin answered with a raise is put right and nothing else moves.
    arrangeZ() {
        const columns = Array.from(this.columns.iterator());
        const active = this.getLastFocusedColumn() ?? columns[0];
        if (active === undefined) {
            return;
        }
        const index = columns.indexOf(active);
        let frontToBack = [active, ...columns.slice(0, index), ...columns.slice(index + 1)];
        if (this.pinned !== null && active !== this.pinned.column) {
            // scrolled columns slide under the pinned one
            frontToBack = [this.pinned.column, ...frontToBack.filter(column => column !== this.pinned.column)];
        }
        const wanted = [];
        for (const column of frontToBack.reverse()) {
            for (const window of column.zOrder()) {
                if (!window.client.isGone()) {
                    wanted.push(window.client.kwinClient);
                }
            }
        }
        // a floating window (or one on another output) has the focus: raising the tiles would put them over it
        const activeWindow = Workspace.activeWindow;
        if (activeWindow !== null && !wanted.includes(activeWindow)) {
            return;
        }
        const stack = Workspace.stackingOrder;
        let last = -1;
        let right = true;
        for (const kwinClient of wanted) {
            const position = stack.indexOf(kwinClient);
            if (position < 0) {
                continue;
            }
            if (position < last) {
                right = false;
                break;
            }
            last = position;
        }
        if (!right) {
            for (const kwinClient of wanted) {
                Workspace.raiseWindow(kwinClient);
            }
        }
    }
    // maximizeSingleColumn: with one or two columns, adding or removing one changes the width of the other
    lonelinessChanges() {
        return this.desktop.profile.desktop.maximizeSingleColumn && this.columns.length() <= 2;
    }
    onColumnAdded(column, leftColumn) {
        leftColumn = this.keepOffPin(leftColumn);
        if (leftColumn === null) {
            this.columns.insertStart(column);
        }
        else {
            this.columns.insertAfter(column, leftColumn);
        }
        this.columnsSetX(this.lonelinessChanges() ? this.columns.getFirst() : column);
        if (this.getLastFocusedColumn() === null) {
            this.lastFocusedColumn = column;
        }
        this.desktop.onLayoutChanged();
        this.desktop.autoAdjustScroll();
    }
    onColumnOpened(column, previous, scrollX) {
        if (previous === null || this.getLeftColumn(column) !== previous) {
            return;
        }
        if (this.lastFocusedColumn === column) {
            this.returnTo = { column: previous, scrollX: scrollX };
        }
        else {
            this.opened = { column: column, previous: previous, scrollX: scrollX };
        }
    }
    onColumnRemoved(column, passFocus) {
        const isLastColumn = this.columns.length() === 1;
        const rightColumn = this.getRightColumn(column);
        const leftColumn = this.getLeftColumn(column);
        // like niri: the right neighbour gets the focus, or the left one when the closed one was the last, or the one it
        // was opened from
        const returnTo = this.returnTo !== null && column === this.lastFocusedColumn && this.returnTo.column === leftColumn ? this.returnTo : null;
        let columnToFocus = isLastColumn ? null : returnTo !== null ? leftColumn : rightColumn ?? leftColumn;
        if (columnToFocus !== null && columnToFocus.isEmpty()) {
            const goRight = columnToFocus === rightColumn;
            columnToFocus = this.findNonEmptyColumn(columnToFocus, goRight, column) ?? this.findNonEmptyColumn(columnToFocus, !goRight, column);
        }
        if (this.opened !== null && this.opened.column === column) {
            this.opened = null;
        }
        if (this.viewRestore !== null && this.viewRestore.column === column) {
            this.viewRestore = null;
        }
        if (column === this.lastFocusedColumn) {
            this.lastFocusedColumn = columnToFocus;
            this.returnTo = null;
        }
        else if (this.returnTo !== null && (this.returnTo.column === column || this.lastFocusedColumn === null)) {
            this.returnTo = null;
        }
        if (this.pinned !== null && this.pinned.column === column) {
            this.pinned = null;
        }
        this.columns.remove(column);
        // a pin needs something to scroll beside it
        if (this.pinned !== null && this.columns.length() < 2) {
            this.pinned = null;
        }
        this.columnsSetX(this.lonelinessChanges() ? this.columns.getFirst() : rightColumn);
        this.desktop.onLayoutChanged();
        if (returnTo !== null) {
            this.desktop.setScroll(returnTo.scrollX, false);
        }
        this.desktop.recenterLoneColumn();
        if (columnToFocus !== null) {
            switch (passFocus) {
                case 1 /* FocusPassing.Type.Immediate */:
                    columnToFocus.getWindowToFocus().focus();
                    this.focusPasser.request(columnToFocus.getWindowToFocus().client.kwinClient);
                    this.ensureInView(columnToFocus);
                    return;
                case 2 /* FocusPassing.Type.OnUnfocus */:
                    this.focusPasser.request(columnToFocus.getWindowToFocus().client.kwinClient);
                    this.ensureInView(columnToFocus);
                    return;
            }
        }
        this.desktop.autoAdjustScroll();
    }
    findNonEmptyColumn(start, goRight, removed) {
        for (let c = start; c !== null; c = goRight ? this.getRightColumn(c) : this.getLeftColumn(c)) {
            if (c !== removed && !c.isEmpty()) {
                return c;
            }
        }
        return null;
    }
    // a view left where a closed window was would show an empty desktop when KWin had already focused the neighbour; a
    // centering scroller places the column that takes the closed one's place even when it is in view already, as niri does
    ensureInView(column) {
        const recenter = Grid.closingWindow && this.desktop.centersFocusedColumn();
        if (this.columns.length() > 0 && (recenter || !Range.contains(this.desktop.getCurrentVisibleRange(), column))) {
            this.desktop.autoAdjustScroll(recenter);
        }
    }
    onColumnWidthChanged(column) {
        // niri: the view offset is relative to the active column, whichever column changes its width; the active column
        // itself is fitted into the view afterwards
        const focused = this.lastFocusedColumn !== null && this.lastFocusedColumn.grid === this ? this.lastFocusedColumn : null;
        const keepOffset = !this.userResize && focused !== null && this.desktop.keepsViewOffset();
        const offset = keepOffset ? this.desktop.getScrollX() - focused.getLeft() : 0;
        const overflowed = this.width > this.desktop.tilingArea.width;
        this.columnsSetX(column);
        this.desktop.onLayoutChanged();
        if (keepOffset) {
            this.desktop.setScroll(focused.getLeft() + offset, true);
            if (column === focused) {
                this.desktop.fitColumnInView(column);
            }
            // a strip that was scrolled because it overflowed and fits again would keep empty space beside it (issue 116);
            // a view placed by center-visible-columns stays
            if (overflowed && this.getWidth() <= this.desktop.tilingArea.width) {
                this.desktop.setScroll(this.desktop.getScrollX(), false);
            }
        }
        else if (!this.userResize) {
            this.desktop.autoAdjustScroll();
        }
    }
    // niri's consume-or-expel-window-left/right for the focused window: it keeps the focus all the way, so no neighbour
    // is focused or scrolled to while its column is left. An expel keeps the view on the column it came from, a consume
    // keeps the view where it is (or where it was when the window was opened from the target); then the target is
    // fitted, except after a consume to the right, where niri's active index already points at the target
    consumeOrExpel(window, left) {
        const source = window.column;
        const consume = source.getWindowCount() === 1;
        const neighbour = left ? this.getLeftColumn(source) : this.getRightColumn(source);
        const sourceLeft = source.getLeft();
        let scrollX = this.desktop.getScrollX();
        if (consume && left && source === this.lastFocusedColumn && this.returnTo !== null && this.returnTo.column === neighbour) {
            scrollX = this.returnTo.scrollX;
        }
        let target;
        if (consume) {
            if (neighbour === null) {
                return;
            }
            target = neighbour;
        }
        else {
            target = new Column(this, left ? neighbour : source);
            target.setWidth(source.getRegularWidth(), false);
        }
        const fit = !consume || left;
        const previous = this.previousFocusedColumn;
        if (source === this.lastFocusedColumn) {
            this.lastFocusedColumn = target;
        }
        this.returnTo = null;
        this.opened = null;
        this.viewRestore = null;
        window.moveToColumn(target, true, 0 /* FocusPassing.Type.None */);
        this.previousFocusedColumn = previous;
        if (!consume) {
            scrollX += source.getLeft() - sourceLeft;
        }
        this.desktop.setScroll(scrollX, false);
        if (fit) {
            if (this.desktop.keepsViewOffset()) {
                this.desktop.fitColumnInView(target);
            }
            else {
                this.desktop.scrollToColumn(target, true, consume ? null : source);
            }
        }
        this.desktop.recenterLoneColumn();
    }
    onColumnFocused(column, window) {
        const lastFocusedColumn = this.getLastFocusedColumn();
        if (lastFocusedColumn !== null) {
            lastFocusedColumn.restoreToTiled(window);
        }
        const previous = this.getLastFocusedColumn();
        if (column !== this.lastFocusedColumn) {
            this.previousFocusedColumn = this.lastFocusedColumn;
            this.viewRestore = null;
            this.focusMemo = this.lastFocusedColumn === null ? null : { from: this.lastFocusedColumn, scrollX: this.desktop.getScrollX(), time: Date.now() };
            this.returnTo = null;
            if (this.opened !== null && this.opened.column === column) {
                this.returnTo = { column: this.opened.previous, scrollX: this.opened.scrollX };
            }
            this.opened = null;
        }
        this.lastFocusedColumn = column;
        this.desktop.scrollToColumn(column, false, previous === column ? null : previous);
    }
    onScreenSizeChanged() {
        for (const column of this.columns.iterator()) {
            column.updateWidth();
            column.resizeWindows();
        }
        this.columnsSetX(this.columns.getFirst());
    }
    onUserResizeStarted() {
        this.userResize = true;
        this.userResized = true;
    }
    onUserResizeFinished() {
        this.userResize = false;
        for (const column of this.columns.iterator()) {
            column.clearUserResizeTarget();
        }
        this.userResizeFinishedDelayer.run();
    }
    evacuateTail(targetGrid, startColumn) {
        // a snapshot: moving a column makes KWin and Kiri move windows around, and the list changes under a live walk
        for (const column of Array.from(this.columns.iteratorFrom(startColumn))) {
            if (column.grid === this) {
                column.moveToGrid(targetGrid, targetGrid.getLastColumn());
            }
        }
    }
    evacuate(targetGrid) {
        const focused = this.getLastFocusedColumn();
        for (const column of Array.from(this.columns.iterator())) {
            if (column.grid !== this) {
                continue;
            }
            column.moveToGrid(targetGrid, targetGrid.getLastColumn());
        }
        if (focused !== null && focused.grid === targetGrid && targetGrid.getLastFocusedColumn() === null) {
            targetGrid.lastFocusedColumn = focused;
        }
    }
    destroy() {
        this.userResizeFinishedDelayer.destroy();
    }
}
// set while a closed window's column is removed; floating or moving a window does not re-place the view
Grid.closingWindow = false;
var Range;
(function (Range) {
    function create(x, width) {
        return new Basic(x, width);
    }
    Range.create = create;
    function fromRanges(leftRange, rightRange) {
        const left = leftRange.getLeft();
        const right = rightRange.getRight();
        return new Basic(left, right - left);
    }
    Range.fromRanges = fromRanges;
    function contains(parent, child) {
        return child.getLeft() >= parent.getLeft() &&
            child.getRight() <= parent.getRight();
    }
    Range.contains = contains;
    function minus(a, b) {
        const aCenter = a.getLeft() + a.getWidth() / 2;
        const bCenter = b.getLeft() + b.getWidth() / 2;
        return Math.round(aCenter - bCenter);
    }
    Range.minus = minus;
    class Basic {
        constructor(x, width) {
            this.x = x;
            this.width = width;
        }
        getLeft() {
            return this.x;
        }
        getRight() {
            return this.x + this.width;
        }
        getWidth() {
            return this.width;
        }
    }
})(Range || (Range = {}));
class Window {
    constructor(client, column, after) {
        // niri's window heights: auto windows share the free space by weight, a resized one has a fixed height
        this.heightWeight = 1;
        this.fixedHeight = null;
        this.presetHeightIndex = null;
        // the user set keepAbove on this tiled window (an exemption from Dim Inactive, say): it stays until the user clears it
        this.userKeepAbove = false;
        this.writingLayering = false;
        this.leavingMode = false;
        this.client = client;
        this.height = client.kwinClient.frameGeometry.height.round();
        let maximizedMode = this.client.getMaximizedMode();
        if (maximizedMode === undefined) {
            maximizedMode = 0 /* MaximizedMode.Unmaximized */; // defaulting to unmaximized, as this is set in Tiled.prepareClientForTiling
        }
        this.focusedState = {
            fullScreen: this.client.kwinClient.fullScreen,
            maximizedMode: maximizedMode,
        };
        this.column = column;
        this.skipArrange = this.isMaximizedOutsideGrid();
        this.updateLayering();
        column.onWindowAdded(this, true, after);
        // sharing a column ends a window's full-screen or maximized mode, and nothing is listening to that yet
        this.skipArrange = this.isMaximizedOutsideGrid();
    }
    moveToColumn(targetColumn, bottom, passFocus, after) {
        if (targetColumn === this.column) {
            return;
        }
        this.column.onWindowRemoved(this, passFocus);
        this.column = targetColumn;
        targetColumn.onWindowAdded(this, bottom, after);
    }
    setAutoHeight(weight = 1) {
        this.heightWeight = weight;
        this.fixedHeight = null;
        this.presetHeightIndex = null;
    }
    arrange(x, y, width, height, parked = false) {
        const id = String(this.client.kwinClient.internalId);
        if (this.skipArrange) {
            setWindowOutput(id, null);
            return;
        }
        setWindowOutput(id, Workspace.screens.length > 1 ? this.column.grid.desktop.outputName : null);
        if (this.isFocused() && this.shouldReMaximize()) {
            // do this here rather than in `onFocused` to ensure it happens after placement
            // (otherwise placement may not happen at all)
            this.reMaximize();
            return;
        }
        const fillsWidth = this.fillsWidth();
        const fillsHeight = this.fillsHeight();
        if (!fillsWidth && !fillsHeight) {
            this.client.hadSlot = true;
        }
        else {
            [x, y, width, height] = this.fillSlot(x, y, width, height);
        }
        // a window that cannot be as big as its slot keeps the slot's top-left corner, like niri's tile
        const maxWidth = this.client.getMaxWidth();
        const maxHeight = this.client.getMaxHeight();
        if (!fillsWidth && maxWidth > 0) {
            width = Math.min(width, maxWidth);
        }
        if (!fillsHeight && maxHeight > 0) {
            height = Math.min(height, maxHeight);
        }
        if (parked) {
            const [shiftX, shiftY] = this.column.grid.desktop.getParkShift(x, width);
            x += shiftX;
            y += shiftY;
        }
        this.client.place(x, y, width, height, this.column.grid.isUserResizing());
    }
    isColumnInView(x, width) {
        const tilingArea = this.column.grid.desktop.tilingArea;
        return x < rectRight(tilingArea) && x + width > tilingArea.x;
    }
    shouldReMaximize() {
        const config = this.column.grid.config;
        return config.reMaximize && ((!config.tileMaximized && this.focusedState.maximizedMode !== 0 /* MaximizedMode.Unmaximized */) ||
            (!config.tileFullScreen && this.focusedState.fullScreen));
    }
    reMaximize() {
        const config = this.column.grid.config;
        if (!config.tileMaximized && this.focusedState.maximizedMode !== 0 /* MaximizedMode.Unmaximized */) {
            this.client.setMaximize(this.focusedState.maximizedMode === 2 /* MaximizedMode.Horizontally */ || this.focusedState.maximizedMode === 3 /* MaximizedMode.Maximized */, this.focusedState.maximizedMode === 1 /* MaximizedMode.Vertically */ || this.focusedState.maximizedMode === 3 /* MaximizedMode.Maximized */);
        }
        if (!config.tileFullScreen && this.focusedState.fullScreen) {
            this.client.setFullScreen(true);
        }
    }
    focus(warp = true) {
        this.client.focus(warp);
        const kwinClient = this.client.kwinClient;
        if (!this.isFocused()) {
            // in some situations focus assignment just doesn't work, let's do it later
            this.column.grid.focusPasser.request(kwinClient);
        }
    }
    isFocused() {
        return this.client.isFocused();
    }
    onFocused() {
        this.updateLayering();
        if (this.shouldReMaximize()) {
            // We need to maximize/fullscreen this window, but we can't do it here.
            // We need to do it in `arrange` to ensure it happens after placement.
            this.column.grid.desktop.forceArrange();
        }
        this.column.onWindowFocused(this);
        this.column.grid.arrangeZ();
    }
    raise() {
        this.client.raise();
    }
    restoreToTiled() {
        if (this.isFocused()) {
            return;
        }
        const config = this.column.grid.config;
        const wasOutsideGrid = this.isMaximizedOutsideGrid();
        if (!config.tileFullScreen) {
            if (!this.client.windowedFullScreen) {
                this.client.setFullScreen(false);
            }
        }
        if (!config.tileMaximized) {
            this.client.setMaximize(false, false);
        }
        this.updateLayering();
        if (wasOutsideGrid) {
            this.column.grid.desktop.onLayoutChanged();
        }
    }
    // the window shares its column now: it is neither maximized nor full screen (a windowed full screen stays), and it is
    // not maximized again when it gets the focus back
    leaveMaximizedAndFullScreen() {
        this.leavingMode = true; // the changes below must not make the window leave the column it is joining
        try {
            this.leaveModes();
        }
        finally {
            this.leavingMode = false;
        }
    }
    leaveModes() {
        const client = this.client;
        this.focusedState.maximizedMode = 0 /* MaximizedMode.Unmaximized */;
        this.focusedState.fullScreen = false;
        // full screen first: the layout reacts to the end of the maximized mode, and a window that still looks full-screen
        // then is taken for one that must leave the shared column again
        if (client.kwinClient.fullScreen && !client.windowedFullScreen) {
            client.setFullScreen(false);
            client.leavingFullScreen = client.kwinClient.fullScreen;
        }
        if ((client.getMaximizedMode() ?? 0 /* MaximizedMode.Unmaximized */) !== 0 /* MaximizedMode.Unmaximized */) {
            client.setMaximize(false, false);
        }
    }
    onMaximizedChanged(maximizedMode) {
        if (this.isFocused()) {
            this.focusedState.maximizedMode = maximizedMode;
        }
        this.onMaximizedOrFullScreenChanged();
    }
    toggleWindowedFullScreen() {
        const client = this.client;
        const kwinClient = client.kwinClient;
        if (!kwinClient.fullScreenable) {
            return;
        }
        if (client.windowedFullScreen && kwinClient.fullScreen) {
            client.windowedFullScreen = false;
            kwinClient.fullScreen = false;
        }
        else {
            client.windowedFullScreen = true;
            if (kwinClient.fullScreen) {
                this.onFullScreenChanged(true);
            }
            else {
                kwinClient.fullScreen = true;
            }
        }
    }
    makeFullScreenReal() {
        if (this.client.windowedFullScreen) {
            this.client.windowedFullScreen = false;
            this.onFullScreenChanged(this.client.kwinClient.fullScreen);
        }
    }
    onFullScreenChanged(fullScreen) {
        if (this.isFocused()) {
            this.focusedState.fullScreen = fullScreen;
        }
        this.onMaximizedOrFullScreenChanged();
    }
    onMaximizedOrFullScreenChanged() {
        const scrollBefore = this.column.grid.desktop.getScrollX();
        this.skipArrange = this.isMaximizedOutsideGrid();
        this.updateLayering();
        if (!this.leavingMode && (this.fillsWidth() || this.fillsHeight()) && this.column.getWindowCount() > 1 && !this.column.isTabbed()) {
            const newColumn = new Column(this.column.grid, this.column);
            this.moveToColumn(newColumn, true, 0 /* FocusPassing.Type.None */);
        }
        const backToNormal = this.column.updateSizingMode(scrollBefore);
        this.column.grid.onColumnWidthChanged(this.column);
        this.column.grid.desktop.onLayoutChanged();
        if (backToNormal) {
            this.column.grid.onColumnSizingBecameNormal(this.column);
        }
    }
    onKeepAboveChanged() {
        if (this.writingLayering) {
            return;
        }
        this.userKeepAbove = this.client.kwinClient.keepAbove;
        this.updateLayering();
    }
    updateLayering() {
        const config = this.column.grid.config;
        const kwinClient = this.client.kwinClient;
        const outsideGrid = this.isMaximizedOutsideGrid();
        this.writingLayering = true;
        try {
            // KWin makes keepBelow and keepAbove exclusive, so with the user's keepAbove neither is written
            if (config.tiledKeepBelow && !this.userKeepAbove) {
                kwinClient.keepBelow = !outsideGrid && !(this.isFullScreenInGrid() && this.isFocused());
            }
            if (config.maximizedKeepAbove && (outsideGrid || !this.userKeepAbove)) {
                kwinClient.keepAbove = outsideGrid;
            }
        }
        finally {
            this.writingLayering = false;
        }
    }
    getMaximizedMode() {
        return this.client.getMaximizedMode() ?? 0 /* MaximizedMode.Unmaximized */;
    }
    isFullScreenInGrid() {
        return this.column.grid.config.tileFullScreen && this.isFullScreen() && !this.client.windowedFullScreen;
    }
    isFullScreen() {
        return this.client.kwinClient.fullScreen && !this.client.leavingFullScreen;
    }
    getMaximizedModeInGrid() {
        return this.column.grid.config.tileMaximized ? this.getMaximizedMode() : 0 /* MaximizedMode.Unmaximized */;
    }
    isMaximizedOutsideGrid() {
        const config = this.column.grid.config;
        return (!config.tileFullScreen && this.isFullScreen() && !this.client.windowedFullScreen) ||
            (!config.tileMaximized && this.getMaximizedMode() !== 0 /* MaximizedMode.Unmaximized */);
    }
    fillsWidth() {
        const maximizedMode = this.getMaximizedModeInGrid();
        return this.isFullScreenInGrid() || maximizedMode === 2 /* MaximizedMode.Horizontally */ || maximizedMode === 3 /* MaximizedMode.Maximized */;
    }
    fillsHeight() {
        const maximizedMode = this.getMaximizedModeInGrid();
        return this.isFullScreenInGrid() || maximizedMode === 1 /* MaximizedMode.Vertically */ || maximizedMode === 3 /* MaximizedMode.Maximized */;
    }
    // a maximized or full-screen window fills its area, like niri's full-screen tile, not the slot: all of it while it is
    // focused and its column is in view, otherwise it reaches past the slot by the column's overflow
    fillSlot(x, y, width, height) {
        const fillArea = this.getFillArea();
        if (this.fillsWidth()) {
            if (this.isFocused() && this.isColumnInView(x, width) && !this.column.grid.desktop.isGestureScrolling() && !this.column.grid.isUserResizing()) {
                x = fillArea.x;
                width = fillArea.width;
            }
            else {
                const [overflowLeft, overflowRight] = this.getOverflow();
                x -= overflowLeft;
                width += overflowLeft + overflowRight;
            }
        }
        if (this.fillsHeight()) {
            y = fillArea.y;
            height = fillArea.height;
        }
        return [x, y, width, height];
    }
    // where the window is for the slot x, y, width, height (the overview draws it there and hands it over to the normal
    // view there): where `arrange` puts it, and a maximized or full-screen window outside the grid where KWin keeps it
    // (the whole screen, not the slot, which leaves room for the panels)
    getFilledRect(x, y, width, height) {
        if (this.isMaximizedOutsideGrid()) {
            const frame = this.client.kwinClient.frameGeometry;
            return [frame.x, frame.y, frame.width, frame.height];
        }
        return this.fillSlot(x, y, width, height);
    }
    getFillArea() {
        const desktop = this.column.grid.desktop;
        return this.isFullScreenInGrid() ? desktop.fullScreenArea : desktop.clientArea;
    }
    getOverflow() {
        if (!this.fillsWidth()) {
            return [0, 0];
        }
        const fillArea = this.getFillArea();
        const tilingArea = this.column.grid.desktop.tilingArea;
        return [
            Math.max(0, tilingArea.x - fillArea.x),
            Math.max(0, rectRight(fillArea) - rectRight(tilingArea)),
        ];
    }
    onFrameGeometryChanged() {
        this.adoptFrameWidth();
        this.column.grid.desktop.onLayoutChanged();
    }
    adoptFrameWidth() {
        if (this.client.isHoldingDefaultWidth()) {
            return;
        }
        const newGeometry = this.client.kwinClient.frameGeometry;
        // while outputs come and go KWin squeezes windows into the screen that is left; those widths must not replace
        // the column's
        // a lone column at full width because of maximizeSingleColumn: that frame is Kiri's own, not the column's width
        if (!Clients.isFrameFullScreenSize(this.client.kwinClient) && !this.column.grid.desktop.isScreenSettling() && !this.column.isAutoFullWidth()) {
            this.column.setWidth(newGeometry.width.round(), true, true);
        }
    }
    // a window left full-screen: a column that had its slot keeps its width, one that arrived full-screen takes the size
    // KWin restores
    onLeftFullScreenFrame() {
        if (!this.client.hadSlot) {
            this.adoptFrameWidth();
        }
    }
    destroy(passFocus) {
        setWindowOutput(String(this.client.kwinClient.internalId), null);
        this.column.onWindowRemoved(this, passFocus);
    }
}
// turns a niri config.kdl into Kiri settings and keys; keep in step with tools/niri2kiri.py
var NiriImport;
(function (NiriImport) {
    const ACTIONS = {
        "focus-column-left": "focus-left",
        "focus-column-right": "focus-right",
        "focus-window-up": "focus-up",
        "focus-window-down": "focus-down",
        "focus-column-first": "focus-start",
        "focus-column-last": "focus-end",
        "move-column-left": "column-move-left",
        "move-column-right": "column-move-right",
        "move-window-up": "window-move-up",
        "move-window-down": "window-move-down",
        "move-column-to-first": "column-move-start",
        "move-column-to-last": "column-move-end",
        "focus-workspace-down": "desktop-next",
        "focus-workspace-up": "desktop-previous",
        "move-column-to-workspace-down": "column-move-to-next-desktop",
        "move-column-to-workspace-up": "column-move-to-previous-desktop",
        "move-window-to-workspace-down": "window-move-to-next-desktop",
        "move-window-to-workspace-up": "window-move-to-previous-desktop",
        "consume-or-expel-window-left": "window-consume-or-expel-left",
        "consume-or-expel-window-right": "window-consume-or-expel-right",
        "switch-focus-between-floating-and-tiling": "window-switch-focus-floating-tiling",
        "consume-window-into-column": "window-consume-into-column",
        "expel-window-from-column": "window-expel-from-column",
        "switch-preset-column-width": "cycle-preset-widths",
        "switch-preset-column-width-back": "cycle-preset-widths-reverse",
        "maximize-column": "column-width-maximize",
        "maximize-window-to-edges": "window-maximize-to-edges",
        "fullscreen-window": "window-toggle-fullscreen",
        "toggle-windowed-fullscreen": "window-toggle-windowed-fullscreen",
        "center-column": "grid-scroll-focused",
        "toggle-window-floating": "window-toggle-floating",
        "toggle-column-tabbed-display": "column-toggle-tabbed",
        "close-window": "window-close",
        "toggle-overview": "overview",
        "show-hotkey-overlay": "show-hotkey-overlay",
        "expand-column-to-available-width": "column-width-expand",
        "switch-preset-window-height": "window-height-cycle-presets",
        "switch-preset-window-height-back": "window-height-cycle-presets-reverse",
        "reset-window-height": "window-height-reset",
        "focus-window-or-workspace-up": "focus-window-or-desktop-up",
        "focus-window-or-workspace-down": "focus-window-or-desktop-down",
        "move-window-up-or-to-workspace-up": "window-move-up-or-to-desktop-up",
        "move-window-down-or-to-workspace-down": "window-move-down-or-to-desktop-down",
        "focus-column-right-or-first": "focus-column-right-or-first",
        "focus-column-left-or-last": "focus-column-left-or-last",
        "focus-window-down-or-column-left": "focus-window-down-or-column-left",
        "focus-window-down-or-column-right": "focus-window-down-or-column-right",
        "focus-window-up-or-column-left": "focus-window-up-or-column-left",
        "focus-window-up-or-column-right": "focus-window-up-or-column-right",
        "focus-window-top": "focus-window-top",
        "focus-window-bottom": "focus-window-bottom",
        "focus-window-down-or-top": "focus-window-down-or-top",
        "focus-window-up-or-bottom": "focus-window-up-or-bottom",
        "swap-window-left": "window-swap-left",
        "swap-window-right": "window-swap-right",
        "center-window": "grid-scroll-focused",
        "center-visible-columns": "column-center-visible",
        "focus-monitor-left": "focus-monitor-left",
        "focus-monitor-right": "focus-monitor-right",
        "focus-monitor-up": "focus-monitor-up",
        "focus-monitor-down": "focus-monitor-down",
        "focus-monitor-next": "focus-monitor-next",
        "focus-monitor-previous": "focus-monitor-previous",
        "move-column-to-monitor-left": "column-move-to-monitor-left",
        "move-column-to-monitor-right": "column-move-to-monitor-right",
        "move-column-to-monitor-up": "column-move-to-monitor-up",
        "move-column-to-monitor-down": "column-move-to-monitor-down",
        "move-column-to-monitor-next": "column-move-to-monitor-next",
        "move-column-to-monitor-previous": "column-move-to-monitor-previous",
        "move-window-to-monitor-left": "window-move-to-monitor-left",
        "move-window-to-monitor-right": "window-move-to-monitor-right",
        "move-window-to-monitor-up": "window-move-to-monitor-up",
        "move-window-to-monitor-down": "window-move-to-monitor-down",
        "move-window-to-monitor-next": "window-move-to-monitor-next",
        "move-window-to-monitor-previous": "window-move-to-monitor-previous",
        "focus-workspace-previous": "desktop-previous-used",
        "move-workspace-down": "desktop-move-down",
        "move-workspace-up": "desktop-move-up",
        "move-window-to-floating": "window-move-to-floating",
        "move-window-to-tiling": "window-move-to-tiling",
        "focus-floating": "focus-floating",
        "focus-tiling": "focus-tiling",
        "focus-window-previous": "focus-window-previous",
        "open-overview": "overview-open",
        "close-overview": "overview-close",
        "toggle-window-rule-opacity": "window-toggle-rule-opacity",
        "switch-preset-window-width": "cycle-preset-widths",
        "switch-preset-window-width-back": "cycle-preset-widths-reverse",
        "set-window-fullscreen": "window-set-fullscreen",
        "unset-window-fullscreen": "window-unset-fullscreen",
        "set-windowed-fullscreen": "window-set-windowed-fullscreen",
        "unset-windowed-fullscreen": "window-unset-windowed-fullscreen",
        "set-window-maximized-to-edges": "window-set-maximized-to-edges",
        "unset-window-maximized-to-edges": "window-unset-maximized-to-edges",
        "focus-window-or-monitor-up": "focus-up",
        "focus-window-or-monitor-down": "focus-down",
        "focus-column-or-monitor-left": "focus-left",
        "focus-column-or-monitor-right": "focus-right",
        "move-column-left-or-to-monitor-left": "column-move-left",
        "move-column-right-or-to-monitor-right": "column-move-right",
    };
    const NO_FOCUS = {
        "move-column-left": "column-move-left-no-focus",
        "move-column-right": "column-move-right-no-focus",
        "move-column-to-first": "column-move-start-no-focus",
        "move-column-to-last": "column-move-end-no-focus",
        "move-window-up": "window-move-up-no-focus",
        "move-window-down": "window-move-down-no-focus",
        "swap-window-left": "window-swap-left-no-focus",
        "swap-window-right": "window-swap-right-no-focus",
    };
    const NUMBERED = {
        "focus-workspace": "desktop-{}",
        "move-column-to-workspace": "column-move-to-desktop-{}",
        "move-window-to-workspace": "window-move-to-desktop-{}",
        "focus-column": "focus-{}",
        "focus-window-in-column": "focus-window-in-column-{}",
        "move-column-to-index": "column-move-to-column-{}",
    };
    const NUMBERED_NO_FOCUS = {
        "move-column-to-index": "column-move-to-column-no-focus-{}",
    };
    const NO_FOCUS_SLOTS = 12;
    const SIZE_SLOTS = 12;
    const MODIFIERS = {
        mod: "Meta", super: "Meta", win: "Meta", ctrl: "Ctrl", control: "Ctrl", shift: "Shift", alt: "Alt",
    };
    const KEYS = {
        page_down: "PgDown", page_up: "PgUp", next: "PgDown", prior: "PgUp",
        comma: ",", period: ".", slash: "/", backslash: "\\", minus: "-", equal: "=", plus: "+",
        bracketleft: "[", bracketright: "]", semicolon: ";", apostrophe: "'", grave: "`",
        return: "Return", space: "Space", tab: "Tab", escape: "Esc", backspace: "Backspace",
        delete: "Del", insert: "Ins", home: "Home", end: "End", print: "Print",
        left: "Left", right: "Right", up: "Up", down: "Down",
    };
    const MODIFIER_ORDER = ["Meta", "Ctrl", "Alt", "Shift"];
    const has = (map, key) => Object.prototype.hasOwnProperty.call(map, key);
    function convertKey(niriKey, mod = "Meta") {
        const parts = niriKey.split("+");
        let key = parts.pop();
        const mods = new Set();
        for (const modifier of parts) {
            const lower = modifier.toLowerCase();
            if (!has(MODIFIERS, lower)) {
                return undefined;
            }
            mods.add(lower === "mod" ? mod : MODIFIERS[lower]);
        }
        if (/^F\d{1,2}$/i.test(key) || key.length === 1) {
            key = key.toUpperCase();
        }
        else if (has(KEYS, key.toLowerCase())) {
            key = KEYS[key.toLowerCase()];
        }
        else {
            return undefined;
        }
        const sorted = MODIFIER_ORDER.filter(modifier => mods.has(modifier));
        return [...sorted, key].join("+");
    }
    NiriImport.convertKey = convertKey;
    function desktopAction(command, names) {
        const arg = command.args[0];
        const noFocusSuffix = command.props["focus"] === "false" ? "-no-focus" : "";
        const slot = (name) => {
            if (!names.includes(name) && names.length < 12) {
                names.push(name);
            }
            return names.indexOf(name) + 1;
        };
        switch (command.name) {
            case "focus-workspace":
            case "move-column-to-workspace":
            case "move-window-to-workspace": {
                const kind = command.name === "focus-workspace" ? "desktop" : command.name === "move-column-to-workspace" ? "column-move-to-desktop" : "window-move-to-desktop";
                if (arg === undefined) {
                    return undefined;
                }
                if (/^\d+$/.test(arg)) {
                    return command.name === "focus-workspace" ? undefined : `${kind}${noFocusSuffix}-${arg}`;
                }
                return noFocusSuffix !== "" || slot(arg) < 1 ? undefined : `${kind}-named-${slot(arg)}`;
            }
            case "set-workspace-name":
                return arg === undefined || slot(arg) < 1 ? undefined : `set-desktop-name-${slot(arg)}`;
            case "unset-workspace-name":
                return arg === undefined ? "unset-desktop-name" : undefined;
            case "move-workspace-to-index":
                return arg !== undefined && /^\d+$/.test(arg) ? `move-desktop-to-index-${arg}` : undefined;
            case "move-column-to-workspace-down":
            case "move-column-to-workspace-up":
                return noFocusSuffix === "" ? undefined : `column-move-to-${command.name.endsWith("down") ? "next" : "previous"}-desktop-no-focus`;
            case "move-window-to-workspace-down":
            case "move-window-to-workspace-up":
                return noFocusSuffix === "" ? undefined : `window-move-to-${command.name.endsWith("down") ? "next" : "previous"}-desktop-no-focus`;
            case "move-column-to-new-workspace-below":
            case "move-column-to-new-workspace-above":
            case "move-window-to-new-workspace-below":
            case "move-window-to-new-workspace-above":
                return arg !== undefined ? undefined : `${command.name.startsWith("move-column") ? "column" : "window"}-move-to-new-desktop-${command.name.endsWith("below") ? "below" : "above"}${noFocusSuffix}`;
        }
        return undefined;
    }
    const MOD_KEYS = { super: "Meta", alt: "Alt", ctrl: "Ctrl", shift: "Shift" };
    // the wheel and mouse button triggers of niri's binds; TouchpadScroll* and TabletStylusButton* have no KWin hook
    const POINTER_TRIGGERS = [
        "WheelScrollDown", "WheelScrollUp", "WheelScrollLeft", "WheelScrollRight",
        "MouseLeft", "MouseRight", "MouseMiddle", "MouseForward", "MouseBack",
    ];
    function convertPointerKey(niriKey, mod = "Meta") {
        const parts = niriKey.split("+");
        const last = parts.pop().toLowerCase();
        const trigger = POINTER_TRIGGERS.find(name => name.toLowerCase() === last);
        if (trigger === undefined) {
            return undefined;
        }
        const keys = convertKey([...parts, "A"].join("+"), mod);
        return keys === undefined ? undefined : keys.substring(0, keys.length - 1) + trigger;
    }
    NiriImport.convertPointerKey = convertPointerKey;
    const UNMAPPED = [
        [/^(spawn|spawn-sh)$/, "starts a program: a Plasma command shortcut (tools/niri2kiri.py --apply makes them)"],
        [/^screenshot/, "screenshots are Spectacle's"],
        [/^(quit|suspend|power-off-monitors|power-on-monitors|change-vt|toggle-touchpad|do-screen-transition)$/, "session and hardware actions are Plasma's"],
        [/^switch-layout$/, "keyboard layouts are Plasma's"],
        [/^toggle-keyboard-shortcuts-inhibit$/, "KWin has its own shortcut inhibit key"],
        [/^(set-dynamic-cast|clear-dynamic-cast|stop-cast)/, "screencast targets are Plasma's"],
        [/^(toggle-debug-tint|debug-toggle)/, "niri renderer debugging"],
        [/monitor/, "monitors are numbered by position, not named, and workspaces are not tied to a monitor (the nearest are focus-monitor-*, move-*-to-monitor-* and screen-switch)"],
        [/^(focus-workspace|move-(window|column)-to-workspace)$/, "this workspace reference is not mapped (a name with focus=false, or more than 12 names)"],
        [/-by-id$|^focus-window$|^load-config-file$|^mru-/, "IPC and window switcher actions cannot be bound"],
    ];
    function unmappedReason(name, args) {
        const found = UNMAPPED.find(([regex]) => regex.test(name));
        return found === undefined ? undefined : found[1];
    }
    NiriImport.unmappedReason = unmappedReason;
    function isFalse(value) {
        return value === "false" || value === "#false";
    }
    function withoutFocus(command) {
        return isFalse(command.props["focus"]);
    }
    function readBinds(nodes, mod) {
        const binds = {};
        const pointer = [];
        const skipped = [];
        const steps = {};
        const overlayEntries = {};
        const slots = { column: [], window: [] };
        let hasBinds = false;
        const bindNames = declaredWorkspaces(nodes);
        for (const block of Kdl.find(nodes, "binds")) {
            hasBinds = true;
            for (const bind of block.children) {
                // `release { action }` needs the key release, which kglobalaccel does not give
                const commands = bind.children.length > 0 && ["press", "release"].includes(bind.children[0].name) ?
                    bind.children.flatMap(node => node.name === "press" ? node.children : [node]) :
                    bind.children.slice(0, 1);
                for (const command of commands) {
                    const args = command.args;
                    let action = desktopAction(command, bindNames);
                    let reason;
                    if (action !== undefined) {
                    }
                    else if (has(NUMBERED, command.name) && args.length > 0 && /^\d+$/.test(args[0])) {
                        const noFocus = withoutFocus(command);
                        if (noFocus && (!has(NUMBERED_NO_FOCUS, command.name) || parseInt(args[0]) > NO_FOCUS_SLOTS)) {
                            reason = `focus=false only for numbers up to ${NO_FOCUS_SLOTS}`;
                        }
                        else {
                            action = (noFocus ? NUMBERED_NO_FOCUS : NUMBERED)[command.name].replace("{}", args[0]);
                        }
                    }
                    else if (withoutFocus(command) && has(NO_FOCUS, command.name)) {
                        action = NO_FOCUS[command.name];
                    }
                    else if (/^set-(column-width|window-width|window-height)$/.test(command.name) && args.length > 0 && SizeChange.parse(args[0]) !== undefined) {
                        action = sizeAction(command.name, args[0].trim(), steps, slots);
                        reason = action === undefined ? `more than ${SIZE_SLOTS} different sizes` : undefined;
                    }
                    else if (command.name === "set-column-display" && (args[0] === "tabbed" || args[0] === "normal")) {
                        action = "column-display-" + args[0];
                    }
                    else if (command.name === "focus-window-previous") {
                        action = focusPreviousAction(command.props["scope"], command.props["filter"]);
                    }
                    else if (has(ACTIONS, command.name)) {
                        action = ACTIONS[command.name];
                    }
                    const description = `bind ${bind.name} ${[command.name, ...args].join(" ")}`;
                    const key = convertKey(bind.name, mod);
                    const pointerKey = key === undefined ? convertPointerKey(bind.name, mod) : undefined;
                    if (command.name === "release") {
                        skipped.push(`bind ${bind.name} release: release actions cannot be bound (kglobalaccel gets no key release)`);
                    }
                    else if (action === undefined) {
                        skipped.push(`${description}: ${reason ?? unmappedReason(command.name, args) ?? "Kiri has no such action"}`);
                    }
                    else if (key !== undefined) {
                        (binds[action] = binds[action] ?? []).push(key);
                        // niri's hotkey-overlay-title: a title shows the action with it, null hides it; a title wins
                        const title = bind.props["hotkey-overlay-title"];
                        if (title !== undefined) {
                            if (title !== "null") {
                                overlayEntries[action] = overlayEntries[action] ?? title;
                            }
                            else if (overlayEntries[action] === undefined) {
                                overlayEntries[action] = null;
                            }
                        }
                    }
                    else if (pointerKey !== undefined) {
                        const cooldown = parseInt(bind.props["cooldown-ms"] ?? "");
                        pointer.push(`${pointerKey}=${action}${cooldown > 0 ? "@" + cooldown : ""}`);
                    }
                    else {
                        skipped.push(`${description}: ${keyReason(bind.name)}`);
                    }
                }
            }
        }
        if (Object.keys(overlayEntries).length > 0) {
            steps["hotkeyOverlayEntries"] = JSON.stringify(overlayEntries);
        }
        if (bindNames.length > 0) {
            steps["desktopBindNames"] = JSON.stringify(bindNames);
        }
        return { binds, pointer: hasBinds ? pointer.join("\n") : undefined, skipped, steps, slots };
    }
    function keyReason(niriKey) {
        const trigger = niriKey.split("+").pop();
        if (/^TouchpadScroll/.test(trigger)) {
            return "touchpad scrolling gives KWin no ticks to bind";
        }
        if (/^TabletStylusButton/.test(trigger)) {
            return "stylus buttons have no KWin hook";
        }
        if (/^(Mod|Super|Ctrl|Control|Shift|Alt|Win)$/i.test(trigger)) {
            return "a modifier on its own cannot be bound";
        }
        if (/^XF86/i.test(trigger)) {
            return "media and hardware keys are Plasma's (tools/niri2kiri.py --apply makes command shortcuts of the spawn ones)";
        }
        return "key or modifier Kiri does not know";
    }
    function focusPreviousAction(scope, filter) {
        const parts = [scope === "workspace" || scope === "output" ? scope : "", filter === "app-id" ? "app" : ""].filter(part => part !== "");
        return ["focus-window-previous", ...parts].join("-");
    }
    // the Kiri action for a size: "+10%" uses the step keys, any other size one of the numbered slots
    function sizeAction(niriName, value, steps, slots) {
        const kind = niriName === "set-window-height" ? "window" : "column";
        const percentStep = /^[+-]\d+%$/.exec(value);
        if (percentStep !== null) {
            const stepName = kind === "column" ? "columnWidthStep" : "windowHeightStep";
            const step = parseInt(value.substring(1));
            if (steps[stepName] === undefined) {
                steps[stepName] = step;
            }
            if (steps[stepName] === step) {
                return (kind === "column" ? "column-width" : "window-height") + (value.startsWith("-") ? "-decrease" : "-increase");
            }
        }
        const list = slots[kind];
        let index = list.indexOf(value);
        if (index < 0) {
            if (list.length >= SIZE_SLOTS) {
                return undefined;
            }
            list.push(value);
            index = list.length - 1;
        }
        return (kind === "column" ? "column-width-set-" : "window-height-set-") + (index + 1);
    }
    function declaredWorkspaces(nodes) {
        const names = [];
        for (const node of Kdl.find(nodes, "workspace")) {
            if (node.args.length > 0 && !names.includes(node.args[0]) && names.length < 12) {
                names.push(node.args[0]);
            }
        }
        return names;
    }
    const COLOR_NAMES = {
        black: "#000000", white: "#ffffff", red: "#ff0000", green: "#008000", lime: "#00ff00",
        blue: "#0000ff", yellow: "#ffff00", orange: "#ffa500", purple: "#800080", pink: "#ffc0cb",
        cyan: "#00ffff", magenta: "#ff00ff", gray: "#808080", grey: "#808080", silver: "#c0c0c0",
        brown: "#a52a2a", transparent: "#00000000",
    };
    function hslToRgb(h, s, l) {
        const a = s * Math.min(l, 1 - l);
        const f = (n) => {
            const k = (n + h * 12) % 12;
            return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
        };
        return [f(0), f(8), f(4)];
    }
    function hex2(x) {
        const v = Math.max(0, Math.min(255, Math.round(x)));
        return (v < 16 ? "0" : "") + v.toString(16);
    }
    function parseColor(value) {
        const v = value.trim().toLowerCase();
        if (has(COLOR_NAMES, v)) {
            return COLOR_NAMES[v];
        }
        const hex = /^#([0-9a-f]{3,8})$/.exec(v);
        if (hex !== null && [3, 4, 6, 8].includes(hex[1].length)) {
            let h = hex[1];
            if (h.length <= 4) {
                h = h.split("").map(c => c + c).join("");
            }
            return "#" + (h.length === 8 && h.substring(6) === "ff" ? h.substring(0, 6) : h);
        }
        const func = /^(rgba?|hsla?)\((.*)\)$/.exec(v);
        if (func !== null) {
            const parts = (func[2].match(/[\d.]+%?/g) ?? []);
            const nums = parts.slice(0, 3).map(x => parseFloat(x));
            if (nums.length === 3 && nums.every(x => !isNaN(x))) {
                let rgb;
                if (func[1].startsWith("rgb")) {
                    rgb = nums.map(x => x);
                }
                else {
                    const hue = (((nums[0] / 360) % 1) + 1) % 1;
                    rgb = hslToRgb(hue, nums[1] / 100, nums[2] / 100).map(x => x * 255);
                }
                let alpha = parts.length > 3 ? parseFloat(parts[3]) : 1;
                if (parts.length > 3 && parts[3].endsWith("%")) {
                    alpha /= 100;
                }
                alpha = isNaN(alpha) ? 1 : Math.max(0, Math.min(1, alpha));
                return "#" + rgb.map(hex2).join("") + (alpha < 1 ? hex2(alpha * 255) : "");
            }
        }
        return undefined;
    }
    NiriImport.parseColor = parseColor;
    function gradientString(node, warn) {
        if (node === undefined) {
            return undefined;
        }
        const from = parseColor(node.props["from"] ?? "");
        const to = parseColor(node.props["to"] ?? "");
        if (from === undefined || to === undefined) {
            warn(`${node.name} needs from and to colours`);
            return undefined;
        }
        let out = `from=${from} to=${to}`;
        for (const name of ["angle", "relative-to", "in"]) {
            if (node.props[name] !== undefined) {
                out += ` ${name}=${node.props[name]}`;
            }
        }
        return out;
    }
    function oneSize(node) {
        const value = parseFloat(node.args[0]);
        if (!isFinite(value) || value <= 0) {
            return undefined;
        }
        if (node.name === "proportion") {
            return parseFloat((value * 100).toFixed(3)) + "%";
        }
        if (node.name === "fixed") {
            return Math.trunc(value) + "px";
        }
        return undefined;
    }
    function size(node) {
        if (node === undefined) {
            return undefined;
        }
        return node.children.map(oneSize).find(s => s !== undefined);
    }
    function sizes(node) {
        return node === undefined ? "" : node.children.map(oneSize).filter(s => s !== undefined).join(", ");
    }
    const MAX_PIXELS = 10000;
    function number(args) {
        const value = parseFloat(args[0]);
        return isFinite(value) ? Math.max(-MAX_PIXELS, Math.min(MAX_PIXELS, Math.trunc(value))) : undefined;
    }
    function colorSetting(node, key, out, warn) {
        if (node === undefined || node.args.length === 0) {
            return;
        }
        const color = parseColor(node.args[0]);
        if (color !== undefined) {
            out[key] = color;
        }
        else {
            warn(`${key}: colour '${node.args[0]}' not understood`);
        }
    }
    // niri: the gradient wins over a colour
    function colorOrGradient(node, name, key, out, warn) {
        colorSetting(Kdl.child(node, name + "-color"), key + "Color", out, warn);
        const gradient = gradientString(Kdl.child(node, name + "-gradient"), warn);
        if (gradient !== undefined) {
            out[key + "Gradient"] = gradient;
        }
    }
    function ringSettings(node, prefix, out, warn) {
        if (node === undefined) {
            return;
        }
        if (Kdl.child(node, "off")) {
            out[prefix + "Enabled"] = false;
        }
        else if (Kdl.child(node, "on")) {
            out[prefix + "Enabled"] = true;
        }
        const width = Kdl.child(node, "width");
        if (width !== undefined && number(width.args) !== undefined) {
            out[prefix + "Width"] = number(width.args);
        }
        for (const state of ["Active", "Inactive", "Urgent"]) {
            colorOrGradient(node, state.toLowerCase(), prefix + state, out, warn);
        }
    }
    function shadowSettings(node, out, warn) {
        if (node === undefined) {
            return;
        }
        if (Kdl.child(node, "on")) {
            out["shadowEnabled"] = true;
        }
        if (Kdl.child(node, "off")) {
            out["shadowEnabled"] = false;
        }
        const offset = Kdl.child(node, "offset");
        if (offset !== undefined) {
            for (const [axis, key] of [["x", "shadowOffsetX"], ["y", "shadowOffsetY"]]) {
                if (offset.props[axis] !== undefined && !isNaN(parseFloat(offset.props[axis]))) {
                    out[key] = Math.round(parseFloat(offset.props[axis]));
                }
            }
        }
        for (const [name, key] of [["softness", "shadowSoftness"], ["spread", "shadowSpread"]]) {
            const value = Kdl.child(node, name);
            if (value !== undefined && value.args.length > 0 && !isNaN(parseFloat(value.args[0]))) {
                out[key] = Math.round(parseFloat(value.args[0]));
            }
        }
        const behind = Kdl.child(node, "draw-behind-window");
        if (behind !== undefined) {
            out["shadowDrawBehindWindow"] = (behind.args[0] ?? "true") !== "false";
        }
        colorSetting(Kdl.child(node, "color"), "shadowColor", out, warn);
        colorSetting(Kdl.child(node, "inactive-color"), "shadowInactiveColor", out, warn);
    }
    const MATCHERS = {
        "app-id": "appId", "title": "title", "is-floating": "isFloating", "is-active": "isActive", "is-focused": "isFocused",
        "is-active-in-column": "isActiveInColumn", "is-urgent": "isUrgent", "is-window-cast-target": "isWindowCastTarget",
        "at-startup": "atStartup",
    };
    // one match or exclude line as a Kiri matcher; undefined for a matcher Kiri does not know
    function matchOf(node, warn) {
        const entry = {};
        const unknown = Object.keys(node.props).filter(name => !has(MATCHERS, name));
        if (unknown.length > 0) {
            warn(`window-rule/${node.name}: matcher ${unknown.join(", ")} is not supported, a line that uses it is ignored`);
            return undefined;
        }
        for (const [niri, kiri] of Object.entries(MATCHERS)) {
            const value = node.props[niri];
            if (value === undefined) {
                continue;
            }
            if (kiri === "appId" || kiri === "title") {
                if (value !== "") {
                    entry[kiri] = value;
                }
            }
            else {
                entry[kiri] = value === "true";
            }
        }
        return entry;
    }
    function flag(node) {
        return node === undefined ? undefined : node.args[0] !== "false";
    }
    function colorOf(node, warn, what) {
        if (node === undefined || node.args.length === 0) {
            return undefined;
        }
        const color = parseColor(node.args[0]);
        if (color === undefined) {
            warn(`window-rule/${what}: colour '${node.args[0]}' not understood`);
        }
        return color;
    }
    function stateColors(node, out, warn, what) {
        for (const state of ["active", "inactive", "urgent"]) {
            const color = colorOf(Kdl.child(node, state + "-color"), warn, `${what} ${state}`);
            if (color !== undefined) {
                out[state + "Color"] = color;
            }
            const gradient = gradientString(Kdl.child(node, state + "-gradient"), warn);
            if (gradient !== undefined) {
                out[state + "Gradient"] = gradient;
            }
        }
    }
    function ringRule(node, warn) {
        const out = {};
        if (Kdl.child(node, "off")) {
            out["enabled"] = false;
        }
        else if (Kdl.child(node, "on")) {
            out["enabled"] = true;
        }
        const width = Kdl.child(node, "width");
        if (width !== undefined && number(width.args) !== undefined) {
            out["width"] = number(width.args);
        }
        stateColors(node, out, warn, node.name);
        return Object.keys(out).length > 0 ? out : undefined;
    }
    function finiteNumber(raw) {
        const value = parseFloat(raw ?? "");
        return isFinite(value) ? Math.max(-MAX_PIXELS, Math.min(MAX_PIXELS, value)) : undefined;
    }
    function shadowRule(node, warn) {
        const out = {};
        if (Kdl.child(node, "off")) {
            out["enabled"] = false;
        }
        else if (Kdl.child(node, "on")) {
            out["enabled"] = true;
        }
        for (const name of ["softness", "spread"]) {
            const child = Kdl.child(node, name);
            const value = finiteNumber(child?.args[0]);
            if (value !== undefined) {
                out[name] = value;
            }
        }
        const offset = Kdl.child(node, "offset");
        if (offset !== undefined) {
            const x = finiteNumber(offset.props["x"]);
            const y = finiteNumber(offset.props["y"]);
            if (x !== undefined) {
                out["offsetX"] = x;
            }
            if (y !== undefined) {
                out["offsetY"] = y;
            }
        }
        const behind = flag(Kdl.child(node, "draw-behind-window"));
        if (behind !== undefined) {
            out["drawBehindWindow"] = behind;
        }
        const color = colorOf(Kdl.child(node, "color"), warn, "shadow");
        if (color !== undefined) {
            out["color"] = color;
        }
        const inactive = colorOf(Kdl.child(node, "inactive-color"), warn, "shadow inactive");
        if (inactive !== undefined) {
            out["inactiveColor"] = inactive;
        }
        return Object.keys(out).length > 0 ? out : undefined;
    }
    function tabIndicatorRule(node, warn) {
        const out = {};
        stateColors(node, out, warn, "tab-indicator");
        return Object.keys(out).length > 0 ? out : undefined;
    }
    const POSITIONS = ["top-left", "top-right", "bottom-left", "bottom-right", "top", "bottom", "left", "right"];
    // the properties of one window-rule as the keys of a Kiri rule
    function ruleProperties(rule, warn, radiusIsGlobal) {
        const out = {};
        const floating = flag(Kdl.child(rule, "open-floating"));
        if (floating !== undefined) {
            out["tile"] = !floating;
        }
        for (const [niri, kiri] of [["default-column-width", "width"], ["default-window-height", "height"]]) {
            const node = Kdl.child(rule, niri);
            if (node !== undefined) {
                out[kiri] = size(node) ?? "";
            }
        }
        for (const [niri, kiri] of [["open-fullscreen", "fullscreen"], ["open-maximized", "maximized"], ["open-maximized-to-edges", "maximizedToEdges"], ["open-focused", "focused"], ["draw-border-with-background", "drawBorderWithBackground"], ["baba-is-float", "babaIsFloat"], ["tiled-state", "tiledState"]]) {
            const value = flag(Kdl.child(rule, niri));
            if (value !== undefined) {
                out[kiri] = value;
            }
        }
        const workspace = Kdl.child(rule, "open-on-workspace");
        if (workspace !== undefined && workspace.args[0] !== undefined) {
            out["workspace"] = workspace.args[0];
        }
        const display = Kdl.child(rule, "default-column-display");
        if (display !== undefined && (display.args[0] === "tabbed" || display.args[0] === "normal")) {
            out["columnDisplay"] = display.args[0];
        }
        const position = Kdl.child(rule, "default-floating-position");
        const positionX = finiteNumber(position?.props["x"]);
        const positionY = finiteNumber(position?.props["y"]);
        if (position !== undefined && positionX !== undefined && positionY !== undefined) {
            out["floatingPosition"] = { x: positionX, y: positionY };
            const relativeTo = position.props["relative-to"];
            if (relativeTo !== undefined && POSITIONS.includes(relativeTo) && relativeTo !== "top-left") {
                out["floatingPosition"].relativeTo = relativeTo;
            }
        }
        for (const [niri, kiri] of [["min-width", "minWidth"], ["min-height", "minHeight"], ["max-width", "maxWidth"], ["max-height", "maxHeight"]]) {
            const node = Kdl.child(rule, niri);
            if (node !== undefined && number(node.args) !== undefined) {
                out[kiri] = Math.max(0, number(node.args));
            }
        }
        const opacity = Kdl.child(rule, "opacity");
        if (opacity !== undefined && finiteNumber(opacity.args[0]) !== undefined) {
            out["opacity"] = Math.max(0, Math.min(1, finiteNumber(opacity.args[0])));
        }
        for (const [niri, kiri, convert] of [
            ["focus-ring", "focusRing", ringRule], ["border", "border", ringRule],
            ["shadow", "shadow", shadowRule], ["tab-indicator", "tabIndicator", tabIndicatorRule],
        ]) {
            const node = Kdl.child(rule, niri);
            const converted = node === undefined ? undefined : convert(node, warn);
            if (converted !== undefined) {
                out[kiri] = converted;
            }
        }
        const radius = Kdl.child(rule, "geometry-corner-radius");
        if (radius !== undefined && !radiusIsGlobal) {
            const values = radius.args.map(arg => finiteNumber(arg)).filter((value) => value !== undefined);
            if (values.length === 1 || values.length === 4) {
                if (values.length === 4 && values.some(value => value !== values[0])) {
                    warn("window-rule/geometry-corner-radius: different corners are not supported, the largest radius is used for all");
                }
                out["cornerRadius"] = Math.max(0, Math.round(Math.max(...values)));
            }
        }
        return out;
    }
    function windowRules(nodes, warn) {
        const rules = [];
        let radius;
        const warned = new Set();
        for (const rule of Kdl.find(nodes, "window-rule")) {
            const matches = Kdl.find(rule.children, "match");
            const excludeNodes = Kdl.find(rule.children, "exclude");
            const radiusNode = Kdl.child(rule, "geometry-corner-radius");
            const radiusIsGlobal = matches.length === 0 && excludeNodes.length === 0;
            if (radiusIsGlobal && radiusNode !== undefined && number(radiusNode.args) !== undefined && radiusNode.args.length === 1) {
                radius = Math.max(0, number(radiusNode.args));
            }
            const properties = ruleProperties(rule, warn, radiusIsGlobal && radiusNode !== undefined && radiusNode.args.length === 1);
            if (Object.keys(properties).length === 0) {
                continue;
            }
            const excludes = [];
            for (const exclude of excludeNodes) {
                const entry = matchOf(exclude, warn);
                if (entry !== undefined) {
                    excludes.push(entry);
                }
            }
            const lines = matches.length === 0 ? [undefined] : matches;
            for (const match of lines) {
                const entry = match === undefined ? {} : matchOf(match, warn);
                if (entry === undefined) {
                    continue;
                }
                Object.assign(entry, properties);
                if (excludes.length > 0) {
                    entry["exclude"] = excludes;
                }
                rules.push(entry);
            }
        }
        return { rules, radius };
    }
    function sortedKeys(object) {
        const result = {};
        for (const key of Object.keys(object).sort()) {
            result[key] = object[key];
        }
        return result;
    }
    function layoutLookup(blocks) {
        const layout = new Map();
        for (const block of blocks) {
            for (const node of block.children) {
                layout.set(node.name, node);
            }
        }
        return (name) => layout.get(name);
    }
    // the options of niri's LayoutPart as Kiri settings; `base` is the layout below it, `where` names it for messages
    function layoutSettings(blocks, out, warn, base, where = "layout") {
        const L = layoutLookup(blocks);
        const gapsNode = L("gaps");
        const strutsNode = L("struts");
        if (base !== undefined) {
            // niri merges gaps and struts one by one over the layout below
            if (gapsNode !== undefined || strutsNode !== undefined) {
                const gapValue = gapsNode !== undefined ? number(gapsNode.args) : undefined;
                const gap = gapValue ?? base.gaps;
                if (gapValue !== undefined) {
                    out["gapsInnerHorizontal"] = out["gapsInnerVertical"] = gap;
                }
                const struts = strutsNode ?? base.struts;
                for (const [side, name] of [["top", "Top"], ["bottom", "Bottom"], ["left", "Left"], ["right", "Right"]]) {
                    const strut = Kdl.child(struts, side);
                    out["gapsOuter" + name] = gap + (strut !== undefined ? number(strut.args) ?? 0 : 0);
                }
            }
        }
        else if (gapsNode !== undefined && number(gapsNode.args) !== undefined) {
            const gap = number(gapsNode.args);
            out["gapsInnerHorizontal"] = out["gapsInnerVertical"] = gap;
            for (const [side, name] of [["top", "Top"], ["bottom", "Bottom"], ["left", "Left"], ["right", "Right"]]) {
                const strut = Kdl.child(strutsNode, side);
                out["gapsOuter" + name] = gap + (strut !== undefined ? number(strut.args) ?? 0 : 0);
            }
        }
        else if (strutsNode !== undefined) {
            warn("layout/struts: ignored without gaps (Kiri's gaps default is 16, niri's too, so add 'gaps 16' to use them)");
        }
        const center = L("center-focused-column");
        if (center !== undefined) {
            const modes = { "never": "scrollingLazy", "always": "scrollingCentered", "on-overflow": "scrollingOnOverflow" };
            const mode = center.args[0] ?? "never";
            if (has(modes, mode)) {
                for (const key of Object.values(modes)) {
                    out[key] = key === modes[mode];
                }
                out["scrollingGrouped"] = false;
            }
        }
        if (L("always-center-single-column") !== undefined) {
            out["alwaysCenterSingleColumn"] = L("always-center-single-column").args[0] !== "false";
        }
        if (sizes(L("preset-column-widths")) !== "") {
            out["presetWidths"] = sizes(L("preset-column-widths"));
        }
        if (sizes(L("preset-window-heights")) !== "") {
            out["presetHeights"] = sizes(L("preset-window-heights"));
        }
        const defaultWidthNode = L("default-column-width");
        if (defaultWidthNode !== undefined) {
            out["defaultColumnWidth"] = size(defaultWidthNode) ?? "";
        }
        const display = L("default-column-display");
        if (display !== undefined) {
            out["tabbedColumnsByDefault"] = (display.args[0] ?? "") === "tabbed";
        }
        ringSettings(L("focus-ring"), "focusRing", out, warn);
        ringSettings(L("border"), "border", out, warn);
        const tab = L("tab-indicator");
        if (tab !== undefined) {
            if (Kdl.child(tab, "off")) {
                out["tabIndicatorEnabled"] = false;
            }
            else if (Kdl.child(tab, "on")) {
                out["tabIndicatorEnabled"] = true;
            }
            for (const [niri, kiri] of [["width", "tabIndicatorWidth"], ["gap", "tabIndicatorGap"]]) {
                const node = Kdl.child(tab, niri);
                if (node !== undefined && number(node.args) !== undefined) {
                    out[kiri] = number(node.args);
                }
            }
            const length = Kdl.child(tab, "length");
            if (length !== undefined && length.props["total-proportion"] !== undefined && isFinite(parseFloat(length.props["total-proportion"]))) {
                out["tabIndicatorLength"] = parseFloat(length.props["total-proportion"]);
            }
            const position = Kdl.child(tab, "position");
            if (position !== undefined && position.args.length > 0 && ["left", "right", "top", "bottom"].includes(position.args[0])) {
                out["tabIndicatorPosition"] = position.args[0];
            }
            if (Kdl.child(tab, "hide-when-single-tab")) {
                out["tabIndicatorHideWhenSingleTab"] = true;
            }
            if (Kdl.child(tab, "place-within-column")) {
                out["tabIndicatorPlaceWithinColumn"] = true;
            }
            for (const [niri, kiri] of [["gaps-between-tabs", "tabIndicatorGapsBetweenTabs"], ["corner-radius", "tabIndicatorCornerRadius"]]) {
                const node = Kdl.child(tab, niri);
                if (node !== undefined && number(node.args) !== undefined) {
                    out[kiri] = number(node.args);
                }
            }
            for (const state of ["Active", "Inactive", "Urgent"]) {
                colorOrGradient(tab, state.toLowerCase(), "tabIndicator" + state, out, warn);
            }
        }
        shadowSettings(L("shadow"), out, warn);
        const hint = L("insert-hint");
        if (hint !== undefined && base !== undefined) {
            warn(`${where}/layout/insert-hint: the insert hint is global in Kiri`);
        }
        else if (hint !== undefined) {
            if (Kdl.child(hint, "off")) {
                out["insertHintEnabled"] = false;
            }
            else if (Kdl.child(hint, "on")) {
                out["insertHintEnabled"] = true;
            }
            colorSetting(Kdl.child(hint, "color"), "insertHintColor", out, warn);
            const hintGradient = gradientString(Kdl.child(hint, "gradient"), warn);
            if (hintGradient !== undefined) {
                out["insertHintGradient"] = hintGradient;
            }
        }
        colorSetting(L("fullscreen-backdrop-color"), "fullscreenBackdropColor", out, warn);
        colorSetting(L("background-color"), "backgroundColor", out, warn);
        if (base !== undefined && L("empty-workspace-above-first") !== undefined) {
            warn(`${where}/layout/empty-workspace-above-first: it is global in Kiri`);
        }
    }
    function readSettings(nodes, warn) {
        const out = {};
        const globalBlocks = Kdl.find(nodes, "layout");
        layoutSettings(globalBlocks, out, warn);
        const L = layoutLookup(globalBlocks);
        out["hideTitlebars"] = Kdl.find(nodes, "prefer-no-csd").length > 0;
        // niri sets the tiled state together with prefer-no-csd and nothing else, so without it Kiri does not either
        out["tiledState"] = out["hideTitlebars"];
        if (L("empty-workspace-above-first") !== undefined) {
            out["emptyDesktopAboveFirst"] = true;
        }
        const declared = declaredWorkspaces(nodes);
        if (declared.length > 0) {
            out["namedDesktops"] = JSON.stringify(declared);
            if (Kdl.find(nodes, "workspace").some(node => Kdl.child(node, "open-on-output") !== undefined)) {
                warn("workspace blocks: open-on-output is not mapped (the names are)");
            }
        }
        const globalGaps = { gaps: number(L("gaps")?.args ?? []) ?? 16, struts: L("struts") };
        const workspaceLayouts = {};
        for (const node of Kdl.find(nodes, "workspace")) {
            const layoutBlock = Kdl.child(node, "layout");
            if (node.args.length > 0 && layoutBlock !== undefined && !has(workspaceLayouts, node.args[0])) {
                const layoutOut = {};
                layoutSettings([layoutBlock], layoutOut, warn, globalGaps, `workspace "${node.args[0]}"`);
                if (Object.keys(layoutOut).length > 0) {
                    workspaceLayouts[node.args[0]] = sortedKeys(layoutOut);
                }
            }
        }
        if (Object.keys(workspaceLayouts).length > 0) {
            out["desktopLayouts"] = JSON.stringify(workspaceLayouts);
        }
        const outputOverrides = {};
        for (const node of Kdl.find(nodes, "output")) {
            if (node.args.length === 0 || has(outputOverrides, node.args[0])) {
                continue;
            }
            const entry = {};
            const layoutOut = {};
            const layoutBlock = Kdl.child(node, "layout");
            if (layoutBlock !== undefined) {
                layoutSettings([layoutBlock], layoutOut, warn, globalGaps, `output "${node.args[0]}"`);
            }
            if (layoutOut["backgroundColor"] === undefined) {
                colorSetting(Kdl.child(node, "background-color"), "backgroundColor", layoutOut, warn);
            }
            if (Object.keys(layoutOut).length > 0) {
                entry["layout"] = sortedKeys(layoutOut);
            }
            const backdrop = {};
            colorSetting(Kdl.child(node, "backdrop-color"), "backdropColor", backdrop, warn);
            if (backdrop["backdropColor"] !== undefined) {
                entry["backdropColor"] = backdrop["backdropColor"];
            }
            const corners = Kdl.child(node, "hot-corners");
            if (corners !== undefined) {
                const named = ["top-left", "top-right", "bottom-left", "bottom-right"].map(name => Kdl.child(corners, name) !== undefined);
                entry["hotCorners"] = { enabled: Kdl.child(corners, "off") === undefined, topLeft: !named.some(x => x) || named[0], topRight: named[1], bottomLeft: named[2], bottomRight: named[3] };
            }
            if (Object.keys(entry).length > 0) {
                outputOverrides[node.args[0]] = entry;
            }
        }
        if (Object.keys(outputOverrides).length > 0) {
            out["outputOverrides"] = JSON.stringify(outputOverrides);
        }
        for (const block of Kdl.find(nodes, "input")) {
            if (Kdl.child(block, "warp-mouse-to-focus")) {
                out["cursorFollowsFocus"] = true;
            }
            if (Kdl.child(block, "workspace-auto-back-and-forth")) {
                out["desktopAutoBackAndForth"] = true;
            }
            const follows = Kdl.child(block, "focus-follows-mouse");
            if (follows !== undefined) {
                out["focusFollowsMouse"] = true;
                const maxScroll = parseFloat(follows.props["max-scroll-amount"] ?? "");
                out["focusFollowsMouseMaxScroll"] = isNaN(maxScroll) ? 100 : Math.max(0, Math.round(maxScroll));
            }
        }
        const gestures = Kdl.find(nodes, "gestures");
        // niri: `off` disables the corners; naming other corners without top-left leaves only those
        for (const block of gestures) {
            const corners = Kdl.child(block, "hot-corners");
            if (corners !== undefined) {
                out["hotCorner"] = Kdl.child(corners, "off") === undefined;
                const named = ["top-left", "top-right", "bottom-left", "bottom-right"].map(name => Kdl.child(corners, name) !== undefined);
                const none = !named.some(x => x);
                out["hotCornerTopLeft"] = none || named[0];
                out["hotCornerTopRight"] = named[1];
                out["hotCornerBottomLeft"] = named[2];
                out["hotCornerBottomRight"] = named[3];
            }
            for (const [name, prefix, size] of [["dnd-edge-view-scroll", "dndEdgeViewScroll", "trigger-width"], ["dnd-edge-workspace-switch", "dndEdgeWorkspaceSwitch", "trigger-height"]]) {
                const node = Kdl.child(block, name);
                if (node === undefined) {
                    continue;
                }
                const sizeValue = Kdl.child(node, size);
                if (sizeValue !== undefined && !isNaN(parseFloat(sizeValue.args[0]))) {
                    out[prefix + (size === "trigger-width" ? "TriggerWidth" : "TriggerHeight")] = parseFloat(sizeValue.args[0]);
                }
                const delay = Kdl.child(node, "delay-ms");
                if (delay !== undefined && !isNaN(parseFloat(delay.args[0]))) {
                    out[prefix + "Delay"] = Math.round(parseFloat(delay.args[0]));
                }
                const speed = Kdl.child(node, "max-speed");
                if (speed !== undefined && !isNaN(parseFloat(speed.args[0]))) {
                    out[prefix + "MaxSpeed"] = parseFloat(speed.args[0]);
                }
            }
        }
        for (const block of Kdl.find(nodes, "animations")) {
            // niri: `off` of any block turns the animations off, `on` turns them on again
            if (Kdl.child(block, "off") !== undefined) {
                out["animationsOff"] = true;
            }
            if (Kdl.child(block, "on") !== undefined) {
                out["animationsOff"] = false;
            }
            const slowdown = Kdl.child(block, "slowdown");
            if (slowdown !== undefined && !isNaN(parseFloat(slowdown.args[0]))) {
                out["animationsSlowdown"] = Math.max(0, parseFloat(slowdown.args[0]));
            }
            for (const [name, key, fallback] of ANIMATIONS) {
                const node = Kdl.child(block, name);
                if (node !== undefined) {
                    out[key] = animationText(node, fallback, "animations/" + name, warn);
                }
            }
        }
        for (const block of Kdl.find(nodes, "overview")) {
            const zoom = Kdl.child(block, "zoom");
            if (zoom !== undefined && !isNaN(parseFloat(zoom.args[0]))) {
                out["overviewZoom"] = Math.max(0, Math.min(1, parseFloat(zoom.args[0])));
            }
            colorSetting(Kdl.child(block, "backdrop-color"), "overviewBackdropColor", out, warn);
            const shadow = Kdl.child(block, "workspace-shadow");
            if (shadow !== undefined) {
                if (Kdl.child(shadow, "off")) {
                    out["overviewShadowEnabled"] = false;
                }
                if (Kdl.child(shadow, "on")) {
                    out["overviewShadowEnabled"] = true;
                }
                const offset = Kdl.child(shadow, "offset");
                if (offset !== undefined) {
                    for (const [axis, key] of [["x", "overviewShadowOffsetX"], ["y", "overviewShadowOffsetY"]]) {
                        if (offset.props[axis] !== undefined && !isNaN(parseFloat(offset.props[axis]))) {
                            out[key] = parseFloat(offset.props[axis]);
                        }
                    }
                }
                for (const [name, key] of [["softness", "overviewShadowSoftness"], ["spread", "overviewShadowSpread"]]) {
                    const value = Kdl.child(shadow, name);
                    if (value !== undefined && value.args.length > 0 && !isNaN(parseFloat(value.args[0]))) {
                        out[key] = parseFloat(value.args[0]);
                    }
                }
                colorSetting(Kdl.child(shadow, "color"), "overviewShadowColor", out, warn);
            }
        }
        // like niri, a hotkey-overlay block without skip-at-startup shows the overlay at every start
        for (const block of Kdl.find(nodes, "hotkey-overlay")) {
            out["hotkeyOverlaySkipAtStartup"] = Kdl.child(block, "skip-at-startup") !== undefined;
            out["hotkeyOverlayHideNotBound"] = Kdl.child(block, "hide-not-bound") !== undefined;
        }
        return out;
    }
    function mergeRules(niriRules, existing) {
        let base = [];
        try {
            const parsed = JSON.parse(existing ?? "[]");
            if (Array.isArray(parsed)) {
                base = parsed;
            }
        }
        catch (error) {
            log("windowRules is not valid JSON, niri's rules replace it");
        }
        return JSON.stringify([...niriRules, ...base]);
    }
    const ANIMATIONS = [
        ["window-open", "animWindowOpen", "ease-out-expo 150"],
        ["window-close", "animWindowClose", "ease-out-quad 150"],
        ["window-movement", "animWindowMovement", "spring 1 800 0.0001"],
        ["window-resize", "animWindowResize", "spring 1 800 0.0001"],
        ["horizontal-view-movement", "animHorizontalViewMovement", "spring 1 800 0.0001"],
        ["workspace-switch", "animWorkspaceSwitch", "spring 1 1000 0.0001"],
        ["overview-open-close", "animOverviewOpenClose", "spring 1 800 0.0001"],
    ];
    const CURVES = ["linear", "ease-out-quad", "ease-out-cubic", "ease-out-expo"];
    function formatNumber(x) {
        return String(x);
    }
    // like niri's Animation::decode_node
    function animationText(node, fallback, path, warn) {
        if (Kdl.child(node, "custom-shader") !== undefined) {
            warn(`${path}/custom-shader: niri's custom shaders are GLSL for niri's renderer, not KWin's`);
        }
        const [fallbackKind, ...fallbackArgs] = fallback.split(" ");
        const spring = Kdl.child(node, "spring");
        const duration = Kdl.child(node, "duration-ms");
        const curve = Kdl.child(node, "curve");
        if (Kdl.child(node, "off") !== undefined) {
            return "off";
        }
        if (spring !== undefined) {
            const springDefault = fallbackKind === "spring" ? fallbackArgs : ["1", "800", "0.0001"];
            const values = [["damping-ratio", 0], ["stiffness", 1], ["epsilon", 2]].map(([prop, i]) => {
                const value = parseFloat(spring.props[prop] ?? "");
                return isNaN(value) ? springDefault[i] : formatNumber(value);
            });
            return "spring " + values.join(" ");
        }
        if (duration === undefined && curve === undefined) {
            return fallback;
        }
        const easingDefault = fallbackKind === "spring" ? ["ease-out-cubic", "250"] : [fallbackKind, ...fallbackArgs];
        let curveName = easingDefault[0];
        let ms = easingDefault[1];
        let bezier = [];
        if (duration !== undefined && !isNaN(parseFloat(duration.args[0]))) {
            ms = formatNumber(parseFloat(duration.args[0]));
        }
        if (curve !== undefined) {
            const name = curve.args[0] ?? "";
            const points = curve.args.slice(1, 5).map(x => parseFloat(x));
            if (CURVES.includes(name)) {
                curveName = name;
            }
            else if (name === "cubic-bezier" && points.length === 4 && !points.some(x => isNaN(x))) {
                curveName = name;
                bezier = points.map(formatNumber);
            }
            else {
                warn(`${path}: unknown curve ${name}, niri only has linear, ease-out-quad, ease-out-cubic, ease-out-expo and cubic-bezier with 4 numbers`);
            }
        }
        return [curveName, ms, ...bezier].join(" ");
    }
    // what the importer reads, by path in the config
    const MAPPED_OPTIONS = new Set([
        "binds", "prefer-no-csd", "layout", "input", "gestures", "window-rule", "workspace",
        "layout/gaps", "layout/struts", "layout/center-focused-column", "layout/always-center-single-column",
        "layout/preset-column-widths", "layout/preset-window-heights", "layout/default-column-width",
        "layout/default-column-display", "layout/focus-ring", "layout/border", "layout/tab-indicator", "layout/shadow",
        "layout/insert-hint", "layout/fullscreen-backdrop-color", "layout/background-color", "layout/empty-workspace-above-first",
        "input/warp-mouse-to-focus", "input/focus-follows-mouse", "input/mod-key", "input/workspace-auto-back-and-forth", "gestures/hot-corners",
        "window-rule/match", "window-rule/exclude", "window-rule/open-floating", "window-rule/open-fullscreen",
        "window-rule/default-column-width", "window-rule/default-window-height", "window-rule/geometry-corner-radius",
        "window-rule/open-maximized", "window-rule/open-maximized-to-edges", "window-rule/open-focused", "window-rule/open-on-workspace",
        "window-rule/default-column-display", "window-rule/default-floating-position", "window-rule/min-width", "window-rule/min-height",
        "window-rule/max-width", "window-rule/max-height", "window-rule/opacity", "window-rule/focus-ring", "window-rule/border",
        "window-rule/shadow", "window-rule/tab-indicator",
        "window-rule/draw-border-with-background", "window-rule/baba-is-float", "window-rule/tiled-state",
        "window-rule/clip-to-geometry",
        "animations/off", "animations/on", "animations/slowdown", "animations/window-open", "animations/window-close",
        "animations/window-movement", "animations/window-resize", "animations/horizontal-view-movement",
        "animations/workspace-switch", "animations/overview-open-close",
        "hotkey-overlay/skip-at-startup", "hotkey-overlay/hide-not-bound",
    ]);
    const LOOKED_INTO = ["layout", "input", "gestures", "window-rule", "overview", "animations", "hotkey-overlay", "debug"];
    const SKIPPED_OPTIONS = {
        "include": "KWin scripts cannot read files (tools/niri2kiri.py follows includes)",
        "output": "only its layout, background-color, backdrop-color and hot-corners are mapped; the display setup is Plasma's (Display settings)",
        "spawn-at-startup": "programs start with Plasma's autostart",
        "spawn-sh-at-startup": "programs start with Plasma's autostart",
        "screenshot-path": "screenshots are Spectacle's",
        "layer-rule": "layer-shell surfaces (panels, wallpapers) are Plasma's",
        "debug": "niri debug options",
        "environment": "environment variables belong to Plasma (~/.config/plasma-workspace/env)",
        "cursor": "the cursor theme is Plasma's",
        "clipboard": "the clipboard is Klipper's",
        "xwayland-satellite": "KWin runs XWayland itself",
        "switch-events": "KWin scripts get no switch events",
        "recent-windows": "Alt+Tab is KWin's Task Switcher",
        "config-notification": "KWin scripts have no config reload notice",
        "input/keyboard": "Plasma's Keyboard settings (tools/niri2kiri.py --input writes them)",
        "input/touchpad": "Plasma's Touchpad settings (tools/niri2kiri.py --input writes them)",
        "input/mouse": "Plasma's Mouse settings",
        "input/trackpoint": "Plasma's Mouse settings",
        "input/trackball": "Plasma's Mouse settings",
        "input/touch": "Plasma's Touchscreen settings",
        "input/tablet": "Plasma's Drawing Tablet settings",
        "input/mod-key-nested": "only used when niri runs inside another window",
        "overview/zoom": "not configurable yet",
        "overview/backdrop-color": "not configurable yet",
        "overview/workspace-shadow": "not configurable yet",
        "animations/config-notification-open-close": "KWin scripts have no config reload notice to animate",
        "animations/exit-confirmation-open-close": "Kiri has no exit confirmation dialog",
        "animations/screenshot-ui-open": "the screenshot UI is Spectacle's",
        "animations/recent-windows-close": "Alt+Tab is KWin's Task Switcher",
        "window-rule/open-on-output": "Kiri has one layout for all screens",
        "window-rule/on-xdg-activate": "KWin's focus stealing prevention decides",
        "window-rule/block-out-from": "KWin cannot hide a window from screen casts",
        "window-rule/variable-refresh-rate": "adaptive sync is set per output in Plasma's Display settings",
        "window-rule/scroll-factor": "Plasma's input settings; KWin has no per-window scroll scaling",
        "window-rule/pinch-sensitivity": "Plasma's input settings",
        "window-rule/tiled-state": "KWin gives scripts no xdg tiled state",
        "window-rule/background-effect": "the blur effect has no per-window script setting",
        "window-rule/popups": "KWin draws popups itself",
    };
    function optionPaths(nodes) {
        const paths = [];
        for (const node of nodes) {
            if (node.name === "binds") {
                continue;
            }
            if (LOOKED_INTO.includes(node.name) && !has(SKIPPED_OPTIONS, node.name)) {
                node.children.forEach(child => paths.push(`${node.name}/${child.name}`));
            }
            else {
                paths.push(node.name);
            }
        }
        return paths.filter((path, i) => paths.indexOf(path) === i);
    }
    NiriImport.optionPaths = optionPaths;
    function isMappedOption(path) {
        return MAPPED_OPTIONS.has(path);
    }
    NiriImport.isMappedOption = isMappedOption;
    function skippedOptionReason(path) {
        return has(SKIPPED_OPTIONS, path) ? SKIPPED_OPTIONS[path] : undefined;
    }
    NiriImport.skippedOptionReason = skippedOptionReason;
    function reportUnmapped(nodes, warn) {
        for (const path of optionPaths(nodes)) {
            if (!MAPPED_OPTIONS.has(path)) {
                warn(`${path}: ${skippedOptionReason(path) ?? "not supported by Kiri"}`);
            }
        }
    }
    function modKey(nodes, warn) {
        let mod = "Meta";
        for (const block of Kdl.find(nodes, "input")) {
            const node = Kdl.child(block, "mod-key");
            if (node !== undefined) {
                const name = (node.args[0] ?? "Super").toLowerCase();
                if (has(MOD_KEYS, name)) {
                    mod = MOD_KEYS[name];
                }
                else {
                    warn(`input/mod-key ${node.args[0]}: Kiri cannot bind that modifier, Mod stays Super`);
                }
            }
        }
        return mod;
    }
    function parse(text, existingWindowRules) {
        const skipped = [];
        const warn = (msg) => skipped.push(msg);
        let nodes;
        try {
            nodes = Kdl.parse(text);
        }
        catch (error) {
            return { settings: {}, shortcutKeys: {}, skipped: ["could not read the niri config: " + error] };
        }
        const bound = readBinds(nodes, modKey(nodes, warn));
        skipped.push(...bound.skipped);
        const settings = Object.assign(readSettings(nodes, warn), bound.steps);
        reportUnmapped(nodes, warn);
        if (bound.pointer !== undefined) {
            settings["pointerBinds"] = bound.pointer;
        }
        if (bound.slots["column"].length > 0) {
            settings["columnWidthSet"] = bound.slots["column"].join(", ");
        }
        if (bound.slots["window"].length > 0) {
            settings["windowHeightSet"] = bound.slots["window"].join(", ");
        }
        for (const [key, value] of Object.entries(settings)) {
            if (typeof value === "number") {
                if (isFinite(value)) {
                    settings[key] = Math.max(-MAX_PIXELS, Math.min(MAX_PIXELS, value));
                }
                else {
                    delete settings[key];
                }
            }
        }
        const { rules, radius } = windowRules(nodes, warn);
        if (radius !== undefined) {
            settings["cornerRadius"] = radius;
        }
        if (rules.length > 0) {
            settings["windowRules"] = mergeRules(rules, existingWindowRules);
        }
        return { settings, shortcutKeys: bound.binds, skipped };
    }
    NiriImport.parse = parse;
    function apply(config) {
        if (!config.niriConfigEnabled || config.niriConfig.trim() === "") {
            return;
        }
        const result = parse(config.niriConfig, config.windowRules);
        Object.assign(config, result.settings);
        config.shortcutKeys = Object.assign({}, result.shortcutKeys, config.shortcutKeys);
        for (const line of result.skipped) {
            log("niri config, skipped:", line);
        }
    }
    NiriImport.apply = apply;
})(NiriImport || (NiriImport = {}));
// Minimal KDL reader, enough for niri's config.kdl: comments, /- slashdash, quoted and raw strings, properties.
var Kdl;
(function (Kdl) {
    const rawStringStart = /r(#*)"/y;
    const wordRegex = /[^\s{};="/\\]+(?:\/(?!\*|\/)[^\s{};="/\\]*)*/y;
    function tokenize(text) {
        const tokens = [];
        let i = 0;
        const n = text.length;
        while (i < n) {
            const c = text[i];
            if (text.startsWith("//", i)) {
                const end = text.indexOf("\n", i);
                i = end < 0 ? n : end;
            }
            else if (text.startsWith("/*", i)) {
                let depth = 1;
                i += 2;
                while (i < n && depth > 0) {
                    if (text.startsWith("/*", i)) {
                        depth++;
                        i += 2;
                    }
                    else if (text.startsWith("*/", i)) {
                        depth--;
                        i += 2;
                    }
                    else {
                        i++;
                    }
                }
            }
            else if (text.startsWith("/-", i)) {
                tokens.push({ kind: "/-", value: "" });
                i += 2;
            }
            else if (c === "\n") {
                tokens.push({ kind: "\n", value: "" });
                i++;
            }
            else if (c === " " || c === "\t" || c === "\r" || c === "\f" || c === "\v" || c === "\uFEFF") {
                i++;
            }
            else if (c === "\\" && (text[i + 1] === "\n" || text[i + 1] === "\r")) {
                const end = text.indexOf("\n", i);
                i = end < 0 ? n : end + 1; // line continuation
            }
            else if (c === "{" || c === "}" || c === ";" || c === "=") {
                tokens.push({ kind: c, value: "" });
                i++;
            }
            else if (c === "(") { // type annotation like (u8)
                const end = text.indexOf(")", i);
                i = end < 0 ? n : end + 1;
            }
            else {
                rawStringStart.lastIndex = i;
                const raw = rawStringStart.exec(text);
                if (raw !== null) {
                    const bodyStart = i + raw[0].length;
                    const closing = '"' + raw[1];
                    let end = text.indexOf(closing, bodyStart);
                    if (end < 0) {
                        end = n;
                    }
                    tokens.push({ kind: "q", value: text.substring(bodyStart, end) });
                    i = end + closing.length;
                }
                else if (c === '"') {
                    let j = i + 1;
                    let out = "";
                    while (j < n && text[j] !== '"') {
                        if (text[j] === "\\") {
                            j++;
                            const escaped = text[j];
                            out += escaped === "n" ? "\n" : escaped === "t" ? "\t" : escaped ?? "";
                        }
                        else {
                            out += text[j];
                        }
                        j++;
                    }
                    tokens.push({ kind: "q", value: out });
                    i = j + 1;
                }
                else {
                    wordRegex.lastIndex = i;
                    const word = wordRegex.exec(text);
                    if (word === null) {
                        i++;
                        continue;
                    }
                    tokens.push({ kind: "s", value: word[0] });
                    i += word[0].length;
                }
            }
        }
        return tokens;
    }
    function parseNodes(tokens, start) {
        const nodes = [];
        let pos = start;
        while (pos < tokens.length && tokens[pos].kind !== "}") {
            let kind = tokens[pos].kind;
            if (kind === "\n" || kind === ";") {
                pos++;
                continue;
            }
            const skip = kind === "/-";
            if (skip) {
                pos++;
            }
            if (pos >= tokens.length) {
                break;
            }
            const node = { name: tokens[pos].value, args: [], props: {}, children: [] };
            pos++;
            while (pos < tokens.length && tokens[pos].kind !== "\n" && tokens[pos].kind !== ";" && tokens[pos].kind !== "}") {
                kind = tokens[pos].kind;
                if (kind === "/-") {
                    pos++;
                    if (pos >= tokens.length) {
                        break;
                    }
                    if (tokens[pos].kind === "{") {
                        pos = parseNodes(tokens, pos + 1).pos + 1;
                    }
                    else if (pos + 1 < tokens.length && tokens[pos + 1].kind === "=") {
                        pos += 3;
                    }
                    else {
                        pos++;
                    }
                }
                else if (kind === "{") {
                    const inner = parseNodes(tokens, pos + 1);
                    node.children = inner.nodes;
                    pos = inner.pos + 1;
                    break; // the node ends with its children
                }
                else if (pos + 2 < tokens.length && tokens[pos + 1].kind === "=") {
                    node.props[tokens[pos].value] = tokens[pos + 2].value;
                    pos += 3;
                }
                else {
                    node.args.push(tokens[pos].value);
                    pos++;
                }
            }
            if (!skip) {
                nodes.push(node);
            }
        }
        return { nodes, pos };
    }
    function parse(text) {
        return parseNodes(tokenize(text), 0).nodes;
    }
    Kdl.parse = parse;
    function find(nodes, name) {
        return nodes.filter(node => node.name === name);
    }
    Kdl.find = find;
    // the last node with that name (later ones win in niri)
    function child(node, name) {
        const found = node === undefined ? [] : find(node.children, name);
        return found.length > 0 ? found[found.length - 1] : undefined;
    }
    Kdl.child = child;
})(Kdl || (Kdl = {}));
class ClientMatcher {
    constructor(regex) {
        this.regex = regex;
    }
    matches(kwinClient) {
        // a rule's class matches the window's resourceClass or its resourceName
        return this.regex.test(ClientMatcher.getClientString(kwinClient)) ||
            this.regex.test(ClientMatcher.getRuleString(kwinClient.resourceName, kwinClient.caption));
    }
    static getClientString(kwinClient) {
        return ClientMatcher.getRuleString(kwinClient.resourceClass, kwinClient.caption);
    }
    static getRuleString(ruleClass, ruleCaption) {
        return ruleClass + "\0" + ruleCaption;
    }
}
class DesktopFilter {
    constructor(desktopsConfig) {
        this.desktopRegex = DesktopFilter.parseDesktopConfig(desktopsConfig);
    }
    shouldWorkOnDesktop(kwinDesktop) {
        if (this.desktopRegex === null) {
            return true; // Work on all desktops
        }
        return this.desktopRegex.test(kwinDesktop.name);
    }
    static parseDesktopConfig(config) {
        const trimmed = config.trim();
        if (trimmed.length === 0) {
            return null; // Empty config means work on all desktops
        }
        try {
            return new RegExp(`^${trimmed}$`);
        }
        catch (e) {
            notificationInvalidTiledDesktops.sendEvent();
            log(`Invalid regex pattern in tiledDesktops config: ${trimmed}. Working on all desktops.`);
            return null; // Invalid regex means work on all desktops as fallback
        }
    }
}
// niri's title and app-id are Rust `regex` crate patterns that match anywhere in the string. RustRegex turns one into a
// JavaScript RegExp (with the u flag) so that a pattern written for niri means the same here: inline flags like (?i),
// \A and \z, (?P<name>...), \x{...}, POSIX classes like [[:alpha:]], \pL, and the punctuation escapes Rust allows.
// What JavaScript cannot express (class intersection, \b{start}, flags that apply to a part of the pattern only) throws
// or, for flags, applies to the whole pattern.
var RustRegex;
(function (RustRegex) {
    const jsSyntax = "^$\\.*+?()[]{}|/";
    const posixClasses = {
        alnum: "0-9A-Za-z", alpha: "A-Za-z", ascii: "\\x00-\\x7F", blank: " \\t", cntrl: "\\x00-\\x1F\\x7F",
        digit: "0-9", graph: "!-~", lower: "a-z", print: " -~", punct: "!-\\/:-@\\[-`{-~", space: " \\t\\r\\n\\v\\f",
        upper: "A-Z", word: "0-9A-Za-z_", xdigit: "0-9A-Fa-f",
    };
    const generalCategories = new Set([
        "L", "Lu", "Ll", "Lt", "Lm", "Lo", "LC", "M", "Mn", "Mc", "Me", "N", "Nd", "Nl", "No", "P", "Pc", "Pd", "Ps", "Pe",
        "Pi", "Pf", "Po", "S", "Sm", "Sc", "Sk", "So", "Z", "Zs", "Zl", "Zp", "C", "Cc", "Cf", "Cs", "Co", "Cn",
        "Letter", "Lowercase_Letter", "Uppercase_Letter", "Number", "Decimal_Number", "Punctuation", "Symbol", "Separator",
        "Mark", "Other", "Alphabetic", "White_Space", "Emoji", "Lowercase", "Uppercase", "ASCII", "Any",
    ]);
    function unicodeProperty(name, negated) {
        let property = name;
        if (property.startsWith("^")) {
            negated = !negated;
            property = property.substring(1);
        }
        const eq = property.indexOf("=");
        if (eq < 0 && !generalCategories.has(property)) {
            property = "Script=" + property;
        }
        return (negated ? "\\P{" : "\\p{") + property + "}";
    }
    function hex(code) {
        return "\\u{" + code.toString(16) + "}";
    }
    // One escape at `i` (pointing at the backslash). Returns the JavaScript text and the index after it.
    function escape(pattern, i, inClass) {
        const c = pattern[i + 1];
        if (c === undefined) {
            throw new Error("trailing backslash");
        }
        switch (c) {
            case "A":
                return ["^", i + 2];
            case "z":
                return ["$", i + 2];
            case "a":
                return ["\\x07", i + 2];
            case "x": {
                if (pattern[i + 2] === "{") {
                    const end = pattern.indexOf("}", i);
                    if (end < 0) {
                        throw new Error("unclosed \\x{");
                    }
                    return [hex(parseInt(pattern.substring(i + 3, end), 16)), end + 1];
                }
                return ["\\x" + pattern.substr(i + 2, 2), i + 4];
            }
            case "u":
            case "U": {
                const length = c === "u" ? 4 : 8;
                if (pattern[i + 2] === "{") {
                    const end = pattern.indexOf("}", i);
                    if (end < 0) {
                        throw new Error("unclosed \\u{");
                    }
                    return [hex(parseInt(pattern.substring(i + 3, end), 16)), end + 1];
                }
                return [hex(parseInt(pattern.substr(i + 2, length), 16)), i + 2 + length];
            }
            case "p":
            case "P": {
                if (pattern[i + 2] === "{") {
                    const end = pattern.indexOf("}", i);
                    if (end < 0) {
                        throw new Error("unclosed \\p{");
                    }
                    return [unicodeProperty(pattern.substring(i + 3, end), c === "P"), end + 1];
                }
                return [unicodeProperty(pattern[i + 2], c === "P"), i + 3];
            }
            case "d":
            case "D":
            case "w":
            case "W":
            case "s":
            case "S":
            case "n":
            case "r":
            case "t":
            case "f":
            case "v":
                return ["\\" + c, i + 2];
            case "b":
            case "B":
                if (inClass) {
                    throw new Error("\\b in a class");
                }
                if (pattern[i + 2] === "{") {
                    throw new Error("\\b{...} is not supported");
                }
                return ["\\" + c, i + 2];
            case "<":
                return ["\\b(?=\\w)", i + 2];
            case ">":
                return ["\\b(?<=\\w)", i + 2];
            default:
                if (jsSyntax.includes(c) || (inClass && c === "-")) {
                    return ["\\" + c, i + 2];
                }
                if (/[0-9A-Za-z]/.test(c)) {
                    throw new Error("unsupported escape \\" + c);
                }
                return [c, i + 2]; // an escaped punctuation character is just that character
        }
    }
    // Reads the flags of a group opening at `i` ("(?" already seen at i, i+1). Returns null when it is not a flag group.
    function readFlags(pattern, i) {
        const match = /^\(\?([imsUuxR]*)(?:-([imsUuxR]*))?([:)])/.exec(pattern.substring(i));
        return match === null ? null : { on: match[1], off: match[2] ?? "", end: match[3], length: match[0].length };
    }
    function translate(pattern) {
        let flags = "u";
        let verbose = false;
        let out = "";
        let i = 0;
        const n = pattern.length;
        let inClass = false;
        while (i < n) {
            const c = pattern[i];
            if (c === "\\") {
                const [text, next] = escape(pattern, i, inClass);
                out += text;
                i = next;
            }
            else if (inClass) {
                if (c === "[") {
                    const posix = /^\[:(\^?)([a-z]+):\]/.exec(pattern.substring(i));
                    if (posix === null || posixClasses[posix[2]] === undefined) {
                        throw new Error("nested classes are not supported");
                    }
                    if (posix[1] === "^") {
                        throw new Error("negated POSIX classes are not supported");
                    }
                    out += posixClasses[posix[2]];
                    i += posix[0].length;
                }
                else if (c === "]") {
                    inClass = false;
                    out += c;
                    i++;
                }
                else if (c === "&" && pattern[i + 1] === "&" || c === "~" && pattern[i + 1] === "~" || c === "-" && pattern[i + 1] === "-") {
                    throw new Error("class set operations are not supported");
                }
                else {
                    out += c;
                    i++;
                }
            }
            else if (c === "[") {
                inClass = true;
                out += c;
                i++;
                if (pattern[i] === "^") {
                    out += "^";
                    i++;
                }
                if (pattern[i] === "]") {
                    out += "\\]"; // a ] right after the opening bracket is a literal
                    i++;
                }
            }
            else if (c === "(" && pattern[i + 1] === "?") {
                const flagGroup = readFlags(pattern, i);
                if (flagGroup !== null) {
                    for (const flag of flagGroup.on) {
                        if (flag === "i" || flag === "m" || flag === "s") {
                            if (!flags.includes(flag)) {
                                flags += flag;
                            }
                        }
                        else if (flag === "x") {
                            verbose = true;
                        }
                    }
                    out += flagGroup.end === ":" ? "(?:" : "";
                    i += flagGroup.length;
                }
                else if (pattern.startsWith("(?P<", i) || (pattern.startsWith("(?<", i) && pattern[i + 3] !== "=" && pattern[i + 3] !== "!")) {
                    const nameEnd = pattern.indexOf(">", i);
                    if (nameEnd < 0) {
                        throw new Error("unclosed group name");
                    }
                    out += "("; // names are only for lookups, which a match test never does
                    i = nameEnd + 1;
                }
                else if (pattern.startsWith("(?:", i)) {
                    out += "(?:";
                    i += 3;
                }
                else {
                    throw new Error("unsupported group " + pattern.substr(i, 4));
                }
            }
            else if (verbose && /\s/.test(c)) {
                i++;
            }
            else if (verbose && c === "#") {
                const end = pattern.indexOf("\n", i);
                i = end < 0 ? n : end + 1;
            }
            else {
                out += c;
                i++;
            }
        }
        if (inClass) {
            throw new Error("unclosed class");
        }
        return { source: out, flags: flags };
    }
    RustRegex.translate = translate;
    // The pattern as a RegExp for a search anywhere in a string (never global, so `test` keeps no state)
    function compile(pattern) {
        const { source, flags } = translate(pattern);
        return new RegExp(source, flags);
    }
    RustRegex.compile = compile;
})(RustRegex || (RustRegex = {}));
// Window rules from the simple fields of the settings dialog: one entry per line.
function splitRuleList(text) {
    return text.split("\n").map(item => item.trim()).filter(item => item !== "");
}
function getSimpleWindowRules(floatClasses, tileClasses, columnWidthRules) {
    const rules = [];
    for (const entry of splitRuleList(columnWidthRules)) {
        const separator = entry.lastIndexOf("=");
        if (separator <= 0 || separator === entry.length - 1) {
            log("invalid column width rule:", entry);
            continue;
        }
        rules.push({
            class: entry.slice(0, separator).trim(),
            caption: undefined,
            width: entry.slice(separator + 1).trim(),
        });
    }
    for (const windowClass of splitRuleList(floatClasses)) {
        rules.push({ class: windowClass, caption: undefined, tile: false });
    }
    for (const windowClass of splitRuleList(tileClasses)) {
        rules.push({ class: windowClass, caption: undefined, tile: true });
    }
    return rules;
}
const kiriStartedAt = Date.now();
const atStartupMs = 60000;
class RuleMatcher {
    constructor(match, excludes, context) {
        this.match = match;
        this.context = context;
        this.matcher = match.class === undefined && match.caption === undefined ?
            null :
            new ClientMatcher(WindowRuleEnforcer.joinRegexes([WindowRuleEnforcer.getRuleString(match)]));
        this.appId = match.appId === undefined ? null : RustRegex.compile(match.appId);
        this.title = match.title === undefined ? null : RustRegex.compile(match.title);
        this.excludes = excludes.map(exclude => new RuleMatcher(exclude, [], context));
    }
    isDynamic() {
        const match = this.match;
        return match.isFloating !== undefined || match.isActive !== undefined || match.isFocused !== undefined ||
            match.isActiveInColumn !== undefined || match.isUrgent !== undefined || match.atStartup !== undefined ||
            this.excludes.some(exclude => exclude.isDynamic());
    }
    usesAtStartup() {
        return this.match.atStartup !== undefined || this.excludes.some(exclude => exclude.usesAtStartup());
    }
    usesText() {
        return this.matcher !== null || this.appId !== null || this.title !== null || this.excludes.some(exclude => exclude.usesText());
    }
    // `opening`: niri evaluates the rules of a window that is being opened as if it were not focused, active, urgent or
    // floating
    matches(kwinClient, opening = false) {
        const match = this.match;
        const context = this.context;
        return (this.matcher === null || this.matcher.matches(kwinClient)) &&
            (this.appId === null || (kwinClient.resourceClass !== "" && this.appId.test(kwinClient.resourceClass))) && // a window without an app id or title matches no regex, like niri
            (this.title === null || (kwinClient.caption !== "" && this.title.test(kwinClient.caption))) &&
            (match.isFloating === undefined || match.isFloating === (!opening && context.isFloating(kwinClient))) &&
            (match.isActive === undefined || match.isActive === (!opening && context.isActive(kwinClient))) &&
            (match.isFocused === undefined || match.isFocused === (!opening && context.isFocused(kwinClient))) &&
            (match.isActiveInColumn === undefined || match.isActiveInColumn === (opening || context.isActiveInColumn === undefined || context.isActiveInColumn(kwinClient))) &&
            (match.isUrgent === undefined || match.isUrgent === (!opening && context.isUrgent !== undefined && context.isUrgent(kwinClient))) &&
            (match.isWindowCastTarget === undefined || match.isWindowCastTarget === false) &&
            (match.atStartup === undefined || match.atStartup === (context.atStartup !== undefined ? context.atStartup() : Date.now() - kiriStartedAt < atStartupMs)) &&
            !this.excludes.some(exclude => exclude.matches(kwinClient, opening));
    }
}
const noWindowRuleContext = {
    isFloating: () => false,
    isActive: () => false,
    isFocused: () => false,
};
const plainRuleKeys = [
    "tile", "width", "height", "fullscreen", "maximized", "maximizedToEdges", "focused", "workspace", "columnDisplay",
    "floatingPosition", "minWidth", "minHeight", "maxWidth", "maxHeight", "opacity",
];
const plainStyleKeys = ["cornerRadius", "fullscreenBackdropColor", "drawBorderWithBackground", "babaIsFloat", "tiledState"];
const mergedStyleKeys = ["focusRing", "border", "shadow", "tabIndicator"];
class WindowRuleEnforcer {
    constructor(windowRules, tileFullScreen, defaultColumnWidth = "", gapsInnerHorizontal = 0, context = noWindowRuleContext, gapsInnerVertical = 0) {
        this.tileFullScreen = tileFullScreen;
        this.gapsInnerVertical = gapsInnerVertical;
        this.gapsInnerHorizontal = gapsInnerHorizontal;
        this.entries = [];
        for (const rule of windowRules) {
            try {
                this.entries.push({ matcher: new RuleMatcher(rule, rule.exclude ?? [], context), rule });
            }
            catch (error) {
                log("invalid window rule:", JSON.stringify(rule), error);
            }
        }
        for (const entry of this.entries) {
            for (const key of ["width", "height"]) {
                const size = entry.rule[key];
                if (size !== undefined && size !== "") {
                    try {
                        PresetWidths.parseWidth(size, 0);
                    }
                    catch (error) {
                        log(`invalid ${key} in window rule:`, size, error);
                        delete entry.rule[key];
                    }
                }
            }
        }
        this.defaultWidth = null;
        if (defaultColumnWidth.trim() !== "") {
            try {
                this.defaultWidth = PresetWidths.parseWidth(defaultColumnWidth, gapsInnerHorizontal);
            }
            catch (error) {
                log("invalid defaultColumnWidth:", defaultColumnWidth, error);
            }
        }
        this.dynamic = this.entries.some(entry => entry.matcher.isDynamic());
        this.startup = this.entries.some(entry => entry.matcher.usesAtStartup());
        this.text = this.entries.some(entry => entry.matcher.usesText());
        this.titleTile = this.entries.some(entry => entry.rule.tile !== undefined && entry.rule.title !== undefined);
        this.followCaption = WindowRuleEnforcer.createFollowCaptionRegex(this.entries.map(entry => entry.rule));
    }
    hasDynamicRules() {
        return this.dynamic;
    }
    hasStartupRules() {
        return this.startup;
    }
    static startupRemainingMs() {
        return Math.max(0, kiriStartedAt + atStartupMs - Date.now());
    }
    // niri's ResolvedWindowRules::compute
    resolve(kwinClient, opening = false) {
        const resolved = { style: {} };
        const out = resolved;
        const style = resolved.style;
        for (const entry of this.entries) {
            if (!entry.matcher.matches(kwinClient, opening)) {
                continue;
            }
            const rule = entry.rule;
            for (const key of plainRuleKeys) {
                if (rule[key] !== undefined) {
                    out[key] = rule[key];
                }
            }
            for (const key of plainStyleKeys) {
                if (rule[key] !== undefined) {
                    style[key] = rule[key];
                }
            }
            for (const key of mergedStyleKeys) {
                if (rule[key] !== undefined) {
                    style[key] = WindowRuleEnforcer.mergeLook(style[key], rule[key]);
                }
            }
        }
        return resolved;
    }
    // niri's merge of a rule into the ones before it: a field replaces the same field, a colour replaces a gradient and
    // the other way round
    static mergeLook(base, part) {
        const merged = Object.assign({}, base);
        for (const key of Object.keys(part)) {
            const paint = /^(active|inactive|urgent)(Color|Gradient)$/.exec(key);
            if (paint !== null) {
                delete merged[paint[1] + (paint[2] === "Color" ? "Gradient" : "Color")];
            }
            merged[key] = part[key];
        }
        return merged;
    }
    preferTilingOf(resolved) {
        return resolved.tile === true;
    }
    preferFloatingOf(resolved) {
        return resolved.tile === false;
    }
    // niri's compute_open_floating heuristic: a window with a fixed height opens floating
    static hasFixedHeight(kwinClient, resolved) {
        const min = kwinClient.minSize;
        const max = kwinClient.maxSize;
        if (min === undefined || max === undefined) {
            return false;
        }
        const minHeight = Math.max(Math.ceil(min.height), resolved.minHeight ?? 0);
        let maxHeight = Math.floor(max.height);
        if (resolved.maxHeight !== undefined && resolved.maxHeight > 0) {
            maxHeight = maxHeight <= 0 ? resolved.maxHeight : Math.min(maxHeight, resolved.maxHeight);
        }
        return minHeight > 0 && minHeight === maxHeight;
    }
    getColumnWidth(kwinClient, tilingAreaWidth, resolved = this.resolve(kwinClient), profile) {
        if (resolved.width !== undefined) {
            const width = resolved.width === "" ? null : WindowRuleEnforcer.resolveSize(resolved.width, tilingAreaWidth, profile?.layout.gapsInnerHorizontal ?? this.gapsInnerHorizontal);
            return width;
        }
        const defaultWidth = profile === undefined ? this.defaultWidth : profile.defaultColumnWidth;
        return defaultWidth === null ? null : defaultWidth(tilingAreaWidth);
    }
    getWindowHeight(kwinClient, tilingAreaHeight, resolved = this.resolve(kwinClient), profile) {
        if (resolved.height === undefined || resolved.height === "") {
            return null;
        }
        return WindowRuleEnforcer.resolveSize(resolved.height, tilingAreaHeight, profile?.layout.gapsInnerVertical ?? this.gapsInnerVertical);
    }
    // size of a new window that a float rule matches, in pixels of the work area; null when no float rule matches
    getFloatingSize(kwinClient, area, resolved = this.resolve(kwinClient)) {
        if (!this.preferFloatingOf(resolved)) {
            return null;
        }
        return {
            width: WindowRuleEnforcer.resolveFloatingSize(resolved.width, area.width),
            height: WindowRuleEnforcer.resolveFloatingSize(resolved.height, area.height),
        };
    }
    static resolveFloatingSize(size, available) {
        if (size === undefined || size === "") {
            return undefined;
        }
        return WindowRuleEnforcer.resolveSize(size, available, 0) ?? undefined;
    }
    shouldOpenFullScreen(kwinClient, resolved = this.resolve(kwinClient)) {
        return resolved.fullscreen === true;
    }
    static resolveSize(size, available, spacing) {
        try {
            return PresetWidths.parseWidth(size, spacing)(available);
        }
        catch (error) {
            log("invalid size in window rule:", size, error);
            return null;
        }
    }
    shouldTile(kwinClient, resolved = this.resolve(kwinClient)) {
        if (Clients.isKiriSettings(kwinClient)) {
            return false;
        }
        return this.preferTilingOf(resolved) || (kwinClient.normalWindow &&
            !Clients.isFixedSize(kwinClient) &&
            !kwinClient.transient &&
            !kwinClient.modal &&
            kwinClient.managed &&
            kwinClient.wantsInput !== false &&
            kwinClient.pid > -1 &&
            (!kwinClient.fullScreen || this.tileFullScreen) &&
            !this.preferFloatingOf(resolved) &&
            !WindowRuleEnforcer.hasFixedHeight(kwinClient, resolved));
    }
    whyNotTiled(kwinClient, resolved = this.resolve(kwinClient)) {
        const reasons = [];
        if (!kwinClient.moveable && !kwinClient.fullScreen) {
            reasons.push("not moveable");
        }
        if (kwinClient.popupWindow) {
            reasons.push("popup window");
        }
        if (Clients.isProhibitedClass(kwinClient)) {
            reasons.push("prohibited class");
        }
        if (this.preferTilingOf(resolved)) {
            return reasons.join(", ");
        }
        if (!kwinClient.normalWindow) {
            reasons.push("not a normal window");
        }
        if (Clients.isFixedSize(kwinClient)) {
            reasons.push("fixed size (toggle floating or a window rule tiles it)");
        }
        if (kwinClient.transient) {
            reasons.push("transient");
        }
        if (kwinClient.modal) {
            reasons.push("modal");
        }
        if (!kwinClient.managed) {
            reasons.push("not managed");
        }
        if (kwinClient.wantsInput === false) {
            reasons.push("never takes the keyboard focus (xeyes, xclock)");
        }
        if (kwinClient.pid <= -1) {
            reasons.push("no pid");
        }
        if (kwinClient.fullScreen && !this.tileFullScreen) {
            reasons.push("full-screen and tileFullScreen is off");
        }
        if (this.preferFloatingOf(resolved)) {
            reasons.push("a float rule matches");
        }
        if (WindowRuleEnforcer.hasFixedHeight(kwinClient, resolved)) {
            reasons.push("fixed height");
        }
        return reasons.join(", ");
    }
    // niri recomputes the rules when the title, app id or urgency changes; a rule that depends on the caption also moves
    // the window
    initClientSignalManager(world, kwinClient) {
        const follows = this.followCaption.test(kwinClient.resourceClass) || this.followCaption.test(kwinClient.resourceName);
        if (!follows && !this.text && !this.dynamic) {
            return null;
        }
        const enforcer = this;
        const manager = new SignalManager();
        let lastShouldTile = enforcer.shouldTile(kwinClient);
        let lastRules = JSON.stringify(enforcer.resolve(kwinClient));
        const onChanged = (classChanged = false) => {
            // a new app id can match another tile rule, whatever the old one was (a window that names itself late)
            const ruleResult = follows || classChanged || enforcer.titleTile ? enforcer.shouldTile(kwinClient) : lastShouldTile;
            if (ruleResult === lastShouldTile) {
                const rules = JSON.stringify(enforcer.resolve(kwinClient));
                if (enforcer.dynamic || rules !== lastRules) {
                    lastRules = rules;
                    world.do(clientManager => clientManager.refreshRules(kwinClient));
                }
                return;
            }
            lastShouldTile = ruleResult;
            const shouldTile = Clients.canTileNow(kwinClient) && enforcer.shouldTile(kwinClient);
            world.do((clientManager, desktopManager) => {
                if (!clientManager.wasToggledManually(kwinClient)) {
                    const desktop = desktopManager.getDesktopForClient(kwinClient);
                    if (shouldTile && desktop !== undefined) {
                        clientManager.tileKwinClient(kwinClient, desktop.grid);
                    }
                    else {
                        clientManager.floatKwinClient(kwinClient);
                    }
                }
                clientManager.refreshRules(kwinClient);
            });
        };
        manager.connect(kwinClient.captionChanged, () => onChanged());
        if (kwinClient.windowClassChanged !== undefined) {
            manager.connect(kwinClient.windowClassChanged, () => onChanged(true));
        }
        if (this.dynamic && kwinClient.demandsAttentionChanged !== undefined) {
            manager.connect(kwinClient.demandsAttentionChanged, () => onChanged());
        }
        return manager;
    }
    static createFollowCaptionRegex(windowRules) {
        const followCaptionRegexes = [];
        for (const windowRule of windowRules) {
            if (windowRule.tile === undefined) {
                continue;
            }
            const ruleClass = WindowRuleEnforcer.parseRegex(windowRule.class);
            if (WindowRuleEnforcer.parseRegex(windowRule.caption) !== ".*") {
                followCaptionRegexes.push(ruleClass);
            }
        }
        return WindowRuleEnforcer.joinRegexes(followCaptionRegexes);
    }
    static getRuleString(windowRule) {
        return ClientMatcher.getRuleString(WindowRuleEnforcer.wrapParens(WindowRuleEnforcer.parseRegex(windowRule.class)), WindowRuleEnforcer.wrapParens(WindowRuleEnforcer.parseRegex(windowRule.caption)));
    }
    static parseRegex(rawRule) {
        if (rawRule === undefined || rawRule === "" || rawRule === ".*") {
            return ".*";
        }
        else {
            return rawRule;
        }
    }
    static joinRegexes(regexes) {
        if (regexes.length === 0) {
            return new RegExp("a^"); // match nothing
        }
        if (regexes.length === 1) {
            return new RegExp("^(" + regexes[0] + ")$");
        }
        const joinedRegexes = regexes.map(WindowRuleEnforcer.wrapParens).join("|");
        return new RegExp("^(" + joinedRegexes + ")$");
    }
    static wrapParens(str) {
        return "(" + str + ")";
    }
}
class Delayer {
    constructor(delay, f) {
        this.timer = initQmlTimer();
        if (this.timer !== null) {
            this.timer.interval = delay;
            this.timer.triggered.connect(f);
        }
    }
    run() {
        this.timer?.restart();
    }
    stop() {
        this.timer?.stop();
    }
    destroy() {
        try {
            this.timer?.destroy();
        }
        catch (e) {
            // the QML parent is already gone while the script unloads
        }
    }
}
function initQmlTimer() {
    try {
        const timer = Qt.createQmlObject(`import QtQuick 6.0
            Timer {}`, qmlBase);
        return typeof timer?.restart === "function" ? timer : null;
    }
    catch (e) {
        return null; // no QML parent: the script is being unloaded
    }
}
class Doer {
    constructor() {
        this.nCalls = 0;
    }
    do(f) {
        this.nCalls++;
        try {
            f();
        }
        finally {
            this.nCalls--;
        }
    }
    isDoing() {
        return this.nCalls > 0;
    }
}
class LinkedList {
    constructor() {
        this.firstNode = null;
        this.lastNode = null;
        this.itemMap = new Map();
    }
    getNode(item) {
        const node = this.itemMap.get(item);
        if (node === undefined) {
            throw new Error("item not in list");
        }
        return node;
    }
    insertBefore(item, nextItem) {
        const nextNode = this.getNode(nextItem);
        this.insert(item, nextNode.prev, nextNode);
    }
    insertAfter(item, prevItem) {
        const prevNode = this.getNode(prevItem);
        this.insert(item, prevNode, prevNode.next);
    }
    insertStart(item) {
        this.insert(item, null, this.firstNode);
    }
    insertEnd(item) {
        this.insert(item, this.lastNode, null);
    }
    insert(item, prevNode, nextNode) {
        const node = new LinkedList.Node(item);
        this.itemMap.set(item, node);
        this.insertNode(node, prevNode, nextNode);
    }
    insertNode(node, prevNode, nextNode) {
        node.prev = prevNode;
        node.next = nextNode;
        if (nextNode !== null) {
            console.assert(nextNode.prev === prevNode);
            nextNode.prev = node;
        }
        if (prevNode !== null) {
            console.assert(prevNode.next === nextNode);
            prevNode.next = node;
        }
        if (this.firstNode === nextNode) {
            this.firstNode = node;
        }
        if (this.lastNode === prevNode) {
            this.lastNode = node;
        }
    }
    getPrev(item) {
        const prevNode = this.getNode(item).prev;
        return prevNode === null ? null : prevNode.item;
    }
    getNext(item) {
        const nextNode = this.getNode(item).next;
        return nextNode === null ? null : nextNode.item;
    }
    getFirst() {
        if (this.firstNode === null) {
            return null;
        }
        return this.firstNode.item;
    }
    getLast() {
        if (this.lastNode === null) {
            return null;
        }
        return this.lastNode.item;
    }
    getItemAtIndex(index) {
        let node = this.firstNode;
        if (node === null) {
            return null;
        }
        for (let i = 0; i < index; i++) {
            node = node.next;
            if (node === null) {
                return null;
            }
        }
        return node.item;
    }
    remove(item) {
        const node = this.getNode(item);
        this.itemMap.delete(item);
        this.removeNode(node);
    }
    removeNode(node) {
        const prevNode = node.prev;
        const nextNode = node.next;
        if (prevNode !== null) {
            prevNode.next = nextNode;
        }
        if (nextNode !== null) {
            nextNode.prev = prevNode;
        }
        if (this.firstNode === node) {
            this.firstNode = nextNode;
        }
        if (this.lastNode === node) {
            this.lastNode = prevNode;
        }
    }
    contains(item) {
        return this.itemMap.has(item);
    }
    swap(node0, node1) {
        console.assert(node0.next === node1 && node1.prev === node0);
        const prevNode = node0.prev;
        const nextNode = node1.next;
        if (prevNode !== null) {
            prevNode.next = node1;
        }
        node1.next = node0;
        node0.next = nextNode;
        if (nextNode !== null) {
            nextNode.prev = node0;
        }
        node0.prev = node1;
        node1.prev = prevNode;
        if (this.firstNode === node0) {
            this.firstNode = node1;
        }
        if (this.lastNode === node1) {
            this.lastNode = node0;
        }
    }
    move(item, prevItem) {
        const node = this.getNode(item);
        this.removeNode(node);
        if (prevItem === null) {
            this.insertNode(node, null, this.firstNode);
        }
        else {
            const prevNode = this.getNode(prevItem);
            this.insertNode(node, prevNode, prevNode.next);
        }
    }
    moveBack(item) {
        const node = this.getNode(item);
        if (node.prev !== null) {
            console.assert(node !== this.firstNode);
            this.swap(node.prev, node);
        }
    }
    moveForward(item) {
        const node = this.getNode(item);
        if (node.next !== null) {
            console.assert(node !== this.lastNode);
            this.swap(node, node.next);
        }
    }
    length() {
        return this.itemMap.size;
    }
    *iterator() {
        for (let node = this.firstNode; node !== null; node = node.next) {
            yield node.item;
        }
    }
    *iteratorReverse() {
        for (let node = this.lastNode; node !== null; node = node.prev) {
            yield node.item;
        }
    }
    *iteratorFrom(startItem) {
        for (let node = this.getNode(startItem); node !== null; node = node.next) {
            yield node.item;
        }
    }
}
(function (LinkedList) {
    // TODO (optimization): reuse nodes
    class Node {
        constructor(item) {
            this.item = item;
            this.prev = null;
            this.next = null;
        }
    }
    LinkedList.Node = Node;
})(LinkedList || (LinkedList = {}));
class RateLimiter {
    constructor(n, intervalMs) {
        this.n = n;
        this.intervalMs = intervalMs;
        this.i = 0;
        this.intervalStart = 0;
    }
    acquire() {
        const now = Date.now();
        if (now - this.intervalStart >= this.intervalMs) {
            this.i = 0;
            this.intervalStart = now;
        }
        if (this.i < this.n) {
            this.i++;
            return true;
        }
        else {
            return false;
        }
    }
}
class SignalManager {
    constructor() {
        this.connections = [];
    }
    connect(signal, handler) {
        signal.connect(handler);
        this.connections.push({ signal: signal, handler: handler });
    }
    destroy() {
        for (const connection of this.connections) {
            connection.signal.disconnect(connection.handler);
        }
        this.connections = [];
    }
}
function union(array0, array1) {
    const set = new Set([...array0, ...array1]);
    return [...set];
}
function uniq(sortedArray) {
    const filtered = [];
    let lastItem;
    for (const item of sortedArray) {
        if (item !== lastItem) {
            filtered.push(item);
            lastItem = item;
        }
    }
    return filtered;
}
function mapGetOrInit(map, key, defaultItem) {
    const item = map.get(key);
    if (item !== undefined) {
        return item;
    }
    else {
        map.set(key, defaultItem);
        return defaultItem;
    }
}
function findMinPositive(items, evaluate) {
    let bestScore = Infinity;
    let bestItem = undefined;
    for (const item of items) {
        const score = evaluate(item);
        if (score > 0 && score < bestScore) {
            bestScore = score;
            bestItem = item;
        }
    }
    return bestItem;
}
function fillSpace(availableSpace, items) {
    if (items.length === 0) {
        return [];
    }
    const middleSize = findMiddleSize(availableSpace, items);
    const sizes = items.map(item => clamp(middleSize, item.min, item.max));
    if (middleSize !== Math.floor(availableSpace / items.length)) {
        distributeRemainder(availableSpace, middleSize, sizes, items);
    }
    return sizes;
    function findMiddleSize(availableSpace, items) {
        const ranges = buildRanges(items);
        let requiredSpace = items.reduce((acc, item) => acc + item.min, 0);
        for (const range of ranges) {
            const rangeSize = range.end - range.start;
            const maxRequiredSpaceDelta = rangeSize * range.n;
            // nothing can grow in a range of size zero (e.g. only fixed widths), which would divide by zero here
            if (maxRequiredSpaceDelta > 0 && requiredSpace + maxRequiredSpaceDelta >= availableSpace) {
                const positionInRange = (availableSpace - requiredSpace) / maxRequiredSpaceDelta;
                return Math.floor(range.start + rangeSize * positionInRange);
            }
            requiredSpace += maxRequiredSpaceDelta;
        }
        return ranges[ranges.length - 1].end;
    }
    function buildRanges(items) {
        const fenceposts = extractFenceposts(items);
        if (fenceposts.length === 1) {
            return [{
                    start: fenceposts[0].value,
                    end: fenceposts[0].value,
                    n: items.length,
                }];
        }
        const ranges = [];
        let n = 0;
        for (let i = 1; i < fenceposts.length; i++) {
            const startFencepost = fenceposts[i - 1];
            const endFencepost = fenceposts[i];
            n = n - startFencepost.nMax + startFencepost.nMin;
            ranges.push({
                start: startFencepost.value,
                end: endFencepost.value,
                n: n,
            });
        }
        return ranges;
    }
    function extractFenceposts(items) {
        const fenceposts = new Map();
        for (const item of items) {
            mapGetOrInit(fenceposts, item.min, { value: item.min, nMin: 0, nMax: 0 }).nMin++;
            mapGetOrInit(fenceposts, item.max, { value: item.max, nMin: 0, nMax: 0 }).nMax++;
        }
        const array = Array.from(fenceposts.values());
        array.sort((a, b) => a.value - b.value);
        return array;
    }
    function distributeRemainder(availableSpace, middleSize, sizes, constraints) {
        const indexes = Array.from(sizes.keys())
            .filter(i => sizes[i] === middleSize);
        indexes.sort((a, b) => constraints[a].max - constraints[b].max);
        const requiredSpace = sum(...sizes);
        let remainder = availableSpace - requiredSpace;
        let n = indexes.length;
        for (const i of indexes) {
            if (remainder <= 0) {
                break;
            }
            const enlargable = constraints[i].max - sizes[i];
            if (enlargable > 0) {
                const enlarge = Math.min(enlargable, Math.ceil(remainder / n));
                sizes[i] += enlarge;
                remainder -= enlarge;
            }
            n--;
        }
    }
}
// scales widths so they add up to availableSpace exactly, keeping their ratios where min/max allow
function fitProportional(availableSpace, items) {
    const weight = (i) => Math.max(items[i].width, 1);
    const sizes = items.map(() => 0);
    const fixed = items.map(() => false);
    let space = availableSpace;
    // water filling: if the ratio sizes break the limits, pin only the side that is
    // violated more (by total amount) and scale the rest again
    for (let pass = 0; pass <= items.length; pass++) {
        let total = 0;
        items.forEach((_, i) => { if (!fixed[i])
            total += weight(i); });
        if (total === 0)
            break;
        let tooSmall = 0;
        let tooBig = 0;
        items.forEach((item, i) => {
            if (fixed[i])
                return;
            const wanted = weight(i) * space / total;
            if (wanted < item.min)
                tooSmall += item.min - wanted;
            if (wanted > item.max)
                tooBig += wanted - item.max;
        });
        if (tooSmall === 0 && tooBig === 0) {
            items.forEach((_, i) => { if (!fixed[i])
                sizes[i] = weight(i) * space / total; });
            break;
        }
        const pinMin = tooSmall >= tooBig;
        items.forEach((item, i) => {
            if (fixed[i])
                return;
            const wanted = weight(i) * space / total;
            if ((pinMin && wanted < item.min) || (!pinMin && wanted > item.max)) {
                sizes[i] = pinMin ? item.min : item.max;
                fixed[i] = true;
                space -= sizes[i];
            }
        });
    }
    // whole pixels: floor everything, then hand the leftover out one by one where max allows
    const result = sizes.map(Math.floor);
    let left = Math.round(availableSpace) - result.reduce((a, b) => a + b, 0);
    for (let i = 0; left > 0 && i < result.length * 2; i++) {
        const k = i % result.length;
        if (result[k] + 1 <= items[k].max) {
            result[k]++;
            left--;
        }
    }
    return result;
}
Number.prototype.round = function () {
    return Math.round(this);
};
Number.prototype.floor = function () {
    return Math.floor(this);
};
Number.prototype.ceil = function () {
    return Math.ceil(this);
};
Function.prototype.partial = function (...head) {
    return (...tail) => this(...head, ...tail);
};
// Pure helpers for touchpad scrolling: velocity estimate, snapping, easing.
class VelocityTracker {
    constructor(windowMs, staleMs) {
        this.windowMs = windowMs;
        this.staleMs = staleMs;
        this.samples = [];
    }
    reset() {
        this.samples = [];
    }
    add(time, value) {
        this.samples.push({ time: time, value: value });
        while (this.samples.length > 2 && time - this.samples[0].time > this.windowMs) {
            this.samples.shift();
        }
    }
    // units per millisecond; 0 if the fingers rested before `now`
    getVelocity(now) {
        if (this.samples.length < 2) {
            return 0;
        }
        const first = this.samples[0];
        const last = this.samples[this.samples.length - 1];
        if (now - last.time > this.staleMs || last.time - first.time < 5) {
            return 0;
        }
        return (last.value - first.value) / (last.time - first.time);
    }
}
// Picks the candidate closest to where the scroll position would coast to.
function pickSnapTarget(candidates, position, velocity, projectionMs) {
    const projected = position + velocity * projectionMs;
    let best = position;
    let bestDistance = Infinity;
    for (const candidate of candidates) {
        const distance = Math.abs(candidate - projected);
        if (distance < bestDistance) {
            best = candidate;
            bestDistance = distance;
        }
    }
    return best;
}
function easeOutCubic(t) {
    const u = 1 - clamp(t, 0, 1);
    return 1 - u * u * u;
}
let translator = null;
function setTranslator(newTranslator) {
    translator = newTranslator;
}
function fillPlaceholders(text, args) {
    return args.length === 0 ? text : text.replace(/%(\d)/g, (match, n) => args[Number(n) - 1] === undefined ? match : String(args[Number(n) - 1]));
}
// a text of the user interface
function tr(text, ...args) {
    return fillPlaceholders(translator === null ? text : translator("", text, "", 0), args);
}
// the same with a context for the translators: what the text is and where it is shown, for words that mean different
// things in different places
function trc(context, text, ...args) {
    return fillPlaceholders(translator === null ? text : translator(context, text, "", 0), args);
}
// a text with a number: `singular` is used for 1, `plural` otherwise (more forms in languages that have them); %1 is the count
function trp(singular, plural, count, ...args) {
    const text = translator === null ? (count === 1 ? singular : plural) : translator("", singular, plural, count);
    return fillPlaceholders(text, [count, ...args]);
}
// marks a text for translation without translating it now (a table built before the translator is set); translate it
// later with tr()
function trNoop(text) {
    return text;
}
// the language the texts are in now: "en" when there is no translation of Kiri for the user's language
function trLanguage() {
    return trc("The ISO code of the language of this translation, two letters, keep it as it is in English only", "en");
}
function log(...args) {
    console.log("Kiri:", ...args);
}
// Every change of the current desktop goes to the journal: "Kiri: desktop 1 -> 2 (swipe)" when Kiri did it,
// "(KWin)" when something else did (a KWin gesture, the pager, a shortcut Kiri does not own).
let desktopCause = null;
// the shortcut event being handled ("desktop-next press"), so that the journal says which key signal switched the desktop
let shortcutEvent = null;
function runShortcutEvent(name, kind, action) {
    shortcutEvent = name + " " + kind;
    if (name.startsWith("desktop-")) {
        log("shortcut", shortcutEvent);
    }
    try {
        action();
    }
    finally {
        shortcutEvent = null;
    }
}
// the output Kiri is switching right now, and the last switch that KWin made on its own (see workspace.ts)
let kiriSwitchOutput = null;
let kwinSwitch = null;
// the desktop each output showed at the last logged change
const lastDesktopLabels = new Map();
function desktopLabel(desktop) {
    const index = Workspace.desktops.indexOf(desktop);
    return index >= 0 ? String(index + 1) : "?";
}
function initDesktopLog() {
    for (const output of Workspace.screens) {
        lastDesktopLabels.set(output.name, desktopLabel(currentDesktopOn(output)));
    }
}
// the only way for Kiri to switch the desktop, so that the journal can say why
function gotoDesktop(desktop, cause, output = Workspace.activeScreen) {
    if (desktop === currentDesktopOn(output)) {
        return;
    }
    desktopCause = cause;
    kiriSwitchOutput = output.name;
    kwinSwitch = null;
    try {
        setCurrentDesktopOn(desktop, output);
    }
    finally {
        desktopCause = null;
        kiriSwitchOutput = null;
    }
}
// Backstop against focus ping-pong: when KWin answers an activation with another one (a modal dialog that takes the focus
// back from its parent) and Kiri reacts to that, the script's own activation signals back into the script and KWin's
// main thread never returns (the whole session hangs). Activations nest at most `maxActivationDepth` deep (KWin emits
// windowActivated inside the assignment), and at most `maxActivations` happen per `activationWindowMs`.
const activationTimes = [];
const maxActivations = 5000;
const activationWindowMs = 1000;
const maxActivationDepth = 8;
let activationDepth = 0;
// for the tests: a mock runs far faster than KWin, and every test starts with a fresh script
function resetActivationGuard() {
    activationTimes.length = 0;
    activationDepth = 0;
}
function activationAllowed(cause) {
    const now = Date.now();
    while (activationTimes.length > 0 && now - activationTimes[0] > activationWindowMs) {
        activationTimes.shift();
    }
    if (activationTimes.length >= maxActivations || activationDepth >= maxActivationDepth) {
        log("too many window activations in a row, not activating (" + cause + ")");
        return false;
    }
    activationTimes.push(now);
    return true;
}
// Workspace.activeWindow = ..., logged when the window is on another desktop: KWin then switches to that desktop,
// which can undo a desktop switch that is still running
function activateWindow(kwinClient, cause) {
    if (!activationAllowed(cause)) {
        return;
    }
    if (!isOnCurrentActivity(kwinClient)) {
        // KWin would switch the activity to show it; only Plasma's activity switcher does that
        log("not activating a window of another activity:", cause);
        return;
    }
    if (!isOnShownDesktop(kwinClient)) {
        log("activating a window of another desktop:", cause, "desktop", desktopLabel(kwinClient.desktops[0]), "now on", desktopLabel(currentDesktopOn(kwinClient.output)));
    }
    activationDepth++;
    try {
        Workspace.activeWindow = kwinClient;
    }
    finally {
        activationDepth--;
    }
}
function logDesktopChange(output) {
    const outputName = output?.name ?? "";
    const now = desktopLabel(currentDesktopOn(output));
    const last = lastDesktopLabels.get(outputName);
    const on = output === undefined || Workspace.screens.length < 2 ? "" : " on " + outputName;
    if (now === last) {
        // every emission is logged, so that a switch that is undone inside the same signal cascade shows up
        log("desktop", now, "->", now + on, "(" + (desktopCause ?? "KWin") + ", unchanged, of", Workspace.desktops.length, "desktops)");
        return;
    }
    log("desktop", last ?? "?", "->", now + on, "(" + (desktopCause ?? "KWin") + ")");
    lastDesktopLabels.set(outputName, now);
}
function clamp(value, min, max) {
    if (value < min) {
        return min;
    }
    if (value > max) {
        return max;
    }
    return value;
}
function sum(...list) {
    return list.reduce((acc, val) => acc + val);
}
function rectEquals(a, b) {
    return a.x === b.x &&
        a.y === b.y &&
        a.width === b.width &&
        a.height === b.height;
}
function pointEquals(a, b) {
    return a.x === b.x &&
        a.y === b.y;
}
function rectRight(rect) {
    return rect.x + rect.width;
}
function rectBottom(rect) {
    return rect.y + rect.height;
}
function rectContainsPoint(rect, point) {
    return rect.x <= point.x &&
        rectRight(rect) >= point.x &&
        rect.y <= point.y &&
        rectBottom(rect) >= point.y;
}
function roundQtRect(rect) {
    return Qt.rect(rect.x.round(), rect.y.round(), rect.width.round(), rect.height.round());
}
function rectRightRound(rect) {
    return rect.x.round() + rect.width.round();
}
function rectBottomRound(rect) {
    return rect.y.round() + rect.height.round();
}
// like niri's touchpad view gesture: the release spring and the choice of where the view comes to rest
class NiriSpring {
    constructor(from, to, velocity, dampingRatio, stiffness, epsilon) {
        this.from = from;
        this.to = to;
        this.velocity = velocity;
        this.stiffness = Math.max(stiffness, 0);
        this.damping = Math.max(dampingRatio, 0) * 2 * Math.sqrt(this.stiffness);
        this.epsilon = Math.max(epsilon, 0);
        this.duration = this.computeDuration();
    }
    value(t) {
        if (t <= 0) {
            return this.from;
        }
        if (t >= this.duration) {
            return this.to;
        }
        return this.oscillate(t);
    }
    oscillate(t) {
        const beta = this.damping / 2;
        const omega0 = Math.sqrt(this.stiffness);
        const x0 = this.from - this.to;
        const envelope = Math.exp(-beta * t);
        if (Math.abs(beta - omega0) <= 1.1920929e-7) {
            return this.to + envelope * (x0 + (beta * x0 + this.velocity) * t);
        }
        else if (beta < omega0) {
            const omega1 = Math.sqrt(omega0 * omega0 - beta * beta);
            return this.to + envelope * (x0 * Math.cos(omega1 * t) + ((beta * x0 + this.velocity) / omega1) * Math.sin(omega1 * t));
        }
        const omega2 = Math.sqrt(beta * beta - omega0 * omega0);
        const cosh = (Math.exp(omega2 * t) + Math.exp(-omega2 * t)) / 2;
        const sinh = (Math.exp(omega2 * t) - Math.exp(-omega2 * t)) / 2;
        return this.to + envelope * (x0 * cosh + ((beta * x0 + this.velocity) / omega2) * sinh);
    }
    computeDuration() {
        const delta = 0.001;
        const beta = this.damping / 2;
        if (beta <= 2.220446049250313e-16) {
            return Infinity;
        }
        if (Math.abs(this.to - this.from) <= 2.220446049250313e-16) {
            return 0;
        }
        const omega0 = Math.sqrt(this.stiffness);
        let x0 = -Math.log(this.epsilon) / beta;
        if (Math.abs(beta - omega0) <= 1.1920929e-7 || beta < omega0) {
            return x0;
        }
        let y0 = this.oscillate(x0);
        let m = (this.oscillate(x0 + delta) - y0) / delta;
        let x1 = (this.to - y0 + m * x0) / m;
        let y1 = this.oscillate(x1);
        for (let i = 0; Math.abs(this.to - y1) > this.epsilon; i++) {
            if (i > 1000) {
                return 0;
            }
            x0 = x1;
            y0 = y1;
            m = (this.oscillate(x0 + delta) - y0) / delta;
            x1 = (this.to - y0 + m * x0) / m;
            y1 = this.oscillate(x1);
            if (!isFinite(y1)) {
                return x0;
            }
        }
        return x1;
    }
}
// like niri's easing curves
function niriCurve(name, points) {
    const point = (t, a, b) => {
        const omt = 1 - t;
        return 3 * omt * omt * t * a + 3 * omt * t * t * b + t * t * t;
    };
    switch (name) {
        case "ease-out-quad":
            return x => 1 - (1 - x) * (1 - x);
        case "ease-out-cubic":
            return x => 1 - Math.pow(1 - x, 3);
        case "ease-out-expo":
            return x => 1 - Math.pow(2, -10 * x);
        case "cubic-bezier":
            return x => {
                if (x <= 2.220446049250313e-16) {
                    return 0;
                }
                if (1 - 2.220446049250313e-16 <= x) {
                    return 1;
                }
                let lo = 0;
                let hi = 1;
                for (let i = 0; i <= 30; i++) {
                    const guess = (lo + hi) / 2;
                    if (x < point(guess, points[0], points[2])) {
                        hi = guess;
                    }
                    else {
                        lo = guess;
                    }
                }
                return point((lo + hi) / 2, points[1], points[3]);
            };
    }
    return x => x;
}
class NiriEasing {
    constructor(from, to, ms, curve, points) {
        this.from = from;
        this.to = to;
        this.duration = Math.max(ms, 0) / 1000;
        this.curve = niriCurve(curve, points);
    }
    value(t) {
        if (t <= 0) {
            return this.from;
        }
        if (t >= this.duration) {
            return this.to;
        }
        return this.curve(t / this.duration) * (this.to - this.from) + this.from;
    }
}
// the animation of one setting text ("off", "spring 1 800 0.0001", "ease-out-expo 150"); `timeFactor` stretches time
// like niri's slowdown; text that is not understood leaves `fallback`
function niriAnimation(text, fallback, from, to, velocity, timeFactor = 1) {
    const parse = (value) => {
        const words = value.trim().split(/\s+/);
        return { kind: words[0], numbers: words.slice(1).map(word => parseFloat(word)) };
    };
    let spec = parse(text);
    const known = (s) => {
        const valid = s.numbers.every(n => !isNaN(n));
        return valid && (s.kind === "off" || (s.kind === "spring" && s.numbers.length === 3) ||
            (s.kind === "cubic-bezier" && s.numbers.length === 5) ||
            (["linear", "ease-out-quad", "ease-out-cubic", "ease-out-expo"].includes(s.kind) && s.numbers.length === 1));
    };
    if (!known(spec)) {
        spec = parse(fallback);
    }
    const n = spec.numbers;
    if (spec.kind === "off") {
        return new NiriEasing(to, to, 0, "linear", []);
    }
    if (spec.kind === "spring") {
        // niri's limits: damping-ratio 0.1 to 10, stiffness at least 1, epsilon 0.00001 to 0.1
        return new NiriSpring(from, to, velocity / timeFactor, clamp(n[0], 0.1, 10), Math.max(n[1], 1) / (timeFactor * timeFactor), clamp(n[2], 0.00001, 0.1));
    }
    if (spec.kind === "cubic-bezier") {
        return new NiriEasing(from, to, n[0] * timeFactor, spec.kind, [clamp(n[1], 0, 1), n[2], clamp(n[3], 0, 1), n[4]]);
    }
    return new NiriEasing(from, to, n[0] * timeFactor, spec.kind, []);
}
// horizontal-view-movement (a spring 1.0 / 800 / 0.0001 by default), slowed down by the animations block (the global off switch does not touch it)
function niriViewAnimation(config, from, to, velocity) {
    // the fingers' release is not an animation the off switch turns off: it ends the same with the animations on or off
    return niriAnimation(config.animHorizontalViewMovement, "spring 1 800 0.0001", from, to, velocity, Math.max(config.animationsSlowdown, 0.001));
}
var NiriSnap;
(function (NiriSnap) {
    function padding(input, width) {
        return clamp((input.viewWidth - width) / 2, 0, input.gaps);
    }
    // niri's compute_new_view_offset, as a view position
    function fit(input, curX, colX, width) {
        const viewWidth = input.viewWidth;
        if (viewWidth <= width) {
            return colX;
        }
        const pad = padding(input, width);
        const newX = colX - pad;
        const newRight = colX + width + pad;
        if (curX <= newX && newRight <= curX + viewWidth) {
            return curX;
        }
        const distLeft = Math.abs(curX - newX);
        const distRight = Math.abs((curX + viewWidth) - newRight);
        return distLeft <= distRight ? colX - pad : colX - (viewWidth - pad - width);
    }
    function choose(input) {
        const columns = input.columns;
        const n = columns.length;
        if (n === 0) {
            return null;
        }
        const w = input.viewWidth;
        const gaps = input.gaps;
        const centering = input.center === "always";
        const snaps = [];
        if (centering) {
            columns.forEach((c, i) => {
                snaps.push({ view: w <= c.width ? c.x : c.x - (w - c.width) / 2, column: i });
            });
        }
        else {
            const overflow = input.center === "on-overflow";
            const points = (c, prev, next) => {
                const pad = padding(input, c.width);
                const center = w <= c.width ? c.x : c.x - (w - c.width) / 2;
                const isOverflowing = (adj) => overflow && adj !== undefined && adj.width + 3 * gaps + c.width > w;
                return {
                    left: isOverflowing(next) ? center : c.x - pad,
                    right: isOverflowing(prev) ? center + w : c.x + c.width + pad,
                };
            };
            const leftmost = points(columns[0], undefined, columns[1]).left;
            const rightmost = points(columns[n - 1], columns[n - 2], undefined).right - w;
            snaps.push({ view: leftmost, column: 0 });
            snaps.push({ view: rightmost, column: n - 1 });
            columns.forEach((c, i) => {
                const p = points(c, columns[i - 1], columns[i + 1]);
                if (leftmost < p.left && p.left < rightmost) {
                    snaps.push({ view: p.left, column: i });
                }
                const right = p.right - w;
                if (leftmost < right && right < rightmost) {
                    snaps.push({ view: right, column: i });
                }
            });
        }
        snaps.sort((a, b) => a.view - b.view);
        let target = snaps[0];
        for (const snap of snaps) {
            if (Math.abs(snap.view - input.targetView) < Math.abs(target.view - input.targetView)) {
                target = snap;
            }
        }
        let column = target.column;
        if (!centering) {
            // focus the furthest column towards the direction of the gesture that is still entirely visible
            if (input.targetView >= input.currentView) {
                for (let i = column + 1; i < n; i++) {
                    const c = columns[i];
                    if (target.view + w < c.x + c.width + padding(input, c.width)) {
                        break;
                    }
                    column = i;
                }
            }
            else {
                for (let i = column - 1; i >= 0; i--) {
                    const c = columns[i];
                    if (c.x - padding(input, c.width) < target.view) {
                        break;
                    }
                    column = i;
                }
            }
        }
        // like niri, the animation starts over towards a target that does not show the column fully, without the velocity
        const c = columns[column];
        const fitted = centering && w > c.width ? c.x - (w - c.width) / 2 : fit(input, target.view, c.x, c.width);
        if (Math.abs(fitted - target.view) >= 1) {
            return { column: column, view: fitted, retargeted: true };
        }
        return { column: column, view: target.view, retargeted: false };
    }
    NiriSnap.choose = choose;
})(NiriSnap || (NiriSnap = {}));
// With "switch desktops independently for each screen" every output shows a desktop of its own; otherwise all outputs
// show the same one. These ask KWin per output, so that both cases work the same way.
function currentDesktopOn(output) {
    if (output !== null && output !== undefined && typeof Workspace.currentDesktopForScreen === "function") {
        return Workspace.currentDesktopForScreen(output) ?? Workspace.currentDesktop;
    }
    return Workspace.currentDesktop;
}
// switches that output only, or every output when KWin keeps the desktops together
function setCurrentDesktopOn(desktop, output) {
    if (output !== null && output !== undefined && typeof Workspace.setCurrentDesktopForScreen === "function") {
        Workspace.setCurrentDesktopForScreen(desktop, output);
    }
    else {
        Workspace.currentDesktop = desktop;
    }
}
function isDesktopShownAnywhere(desktop) {
    if (typeof Workspace.currentDesktopForScreen !== "function") {
        return desktop === Workspace.currentDesktop;
    }
    return Workspace.screens.some(output => currentDesktopOn(output) === desktop);
}
// the window is on the current activity (a window on all activities always is)
function isOnCurrentActivity(kwinClient) {
    return kwinClient.activities.length === 0 || kwinClient.activities.includes(Workspace.currentActivity);
}
// the window is on the desktop its own output shows now (a window on all desktops always is) and on the current activity
function isOnShownDesktop(kwinClient) {
    return isOnCurrentActivity(kwinClient) && (kwinClient.desktops.length === 0 || kwinClient.desktops.includes(currentDesktopOn(kwinClient.output)));
}
function applyMacro(base, value) {
    return base.replace("{}", String(value));
}
// Kiri's own windows (rings, tab indicators, the hotkey overlay) are drawn by the script and never tiled
const ownCaptions = ["kiri-ring", "kiri-hotkeys"];
// a closed tiled X11 window that is mapped again right away (SDL full-screen) keeps its place, full-screen state and focus
const remapHoldMs = 300;
// only windows that are, were or just became full-screen are expected to come back
const remapRecentMs = 2000;
class ClientManager {
    constructor(config, world, desktopManager, pinManager) {
        this.world = world;
        this.desktopManager = desktopManager;
        this.pinManager = pinManager;
        // the window that had the focus before the current one, and when the current one got it
        this.focusedBefore = null;
        this.lastActivationTime = 0;
        this.lastActivationByKiri = false;
        // the shell window (KRunner, a panel popup) that had the focus last
        this.lastShellFocused = null;
        this.shellReturnUntil = 0;
        this.floatingFocusOrder = [];
        this.focusStamps = new Map(); // for focus-window-previous
        this.marks = []; // bookmarked windows, in the order they were marked
        this.lastPickStamp = 0; // the stamp the last activated window had before that activation
        this.focusCounter = 0;
        this.floatingFrames = new Map();
        this.drag = null;
        this.dragPending = null;
        this.overviewDragSlot = null;
        this.closedSlot = null;
        this.rememberedColumns = Object.create(null);
        this.startupTimer = null;
        this.lastInsert = null;
        this.gestureDragState = null;
        this.gestureDragIgnored = -1;
        this.toggledManually = new Set();
        this.restoredFloating = new Set();
        this.restoredManual = new Set();
        this.restoredFrames = new Map();
        this.warpedToTiled = null;
        this.lastWarpReturn = 0;
        this.floatingPresetIndex = { width: new Map(), height: new Map() };
        this.world = world;
        this.config = config;
        this.desktopManager = desktopManager;
        this.pinManager = pinManager;
        this.clientMap = new Map();
        this.lastFocusedClient = null;
        let parsedWindowRules = [];
        try {
            const parsed = JSON.parse(config.windowRules);
            if (!Array.isArray(parsed)) {
                throw new Error("the rules are not a list");
            }
            parsedWindowRules = parsed;
        }
        catch (error) {
            notificationInvalidWindowRules.sendEvent();
            log("failed to parse windowRules:", error);
        }
        this.remapTimer = new Delayer(remapHoldMs, () => this.world.do(() => this.expireClosedSlot()));
        this.windowRuleEnforcer = new WindowRuleEnforcer([...getSimpleWindowRules(config.floatClasses, config.tileClasses, config.columnWidthRules), ...parsedWindowRules], config.tileFullScreen, config.defaultColumnWidth, config.gapsInnerHorizontal, {
            isFloating: kwinClient => this.isFloating(kwinClient),
            isFocused: kwinClient => Workspace.activeWindow === kwinClient,
            isActive: kwinClient => this.isActiveWindow(kwinClient),
            isActiveInColumn: kwinClient => this.isActiveInColumn(kwinClient),
            isUrgent: kwinClient => kwinClient.demandsAttention === true,
        }, config.gapsInnerVertical);
    }
    // niri's at-startup matcher stops matching 60 s after the start
    armStartupTimer() {
        const startupLeft = WindowRuleEnforcer.startupRemainingMs();
        if (this.startupTimer === null && this.windowRuleEnforcer.hasStartupRules() && startupLeft > 0) {
            this.startupTimer = new Delayer(startupLeft + 50, () => this.world.do(() => this.refreshRules()));
            this.startupTimer.run();
        }
    }
    // niri's is-active-in-column
    isActiveInColumn(kwinClient) {
        if (this.isFloating(kwinClient)) {
            return true;
        }
        const window = this.findTiledWindow(kwinClient);
        return window === null || window.column.getWindowToFocus() === window;
    }
    // niri's is-active
    isActiveWindow(kwinClient) {
        if (Workspace.activeWindow === kwinClient) {
            return true;
        }
        const desktop = this.findTiledWindow(kwinClient)?.column.grid.desktop ?? this.desktopManager.getDesktopForClient(kwinClient);
        const column = desktop?.grid.getLastFocusedColumn() ?? null;
        return column !== null && column.getWindowToFocus().client.kwinClient === kwinClient;
    }
    addClient(kwinClient, existing = false, outputName) {
        if (ownCaptions.some(caption => kwinClient.caption.startsWith(caption))) {
            return;
        }
        console.assert(!this.hasClient(kwinClient));
        const open = this.windowRuleEnforcer.resolve(kwinClient, true);
        let wantedDesktop;
        let openOutput;
        if (!existing && outputName === undefined && kwinClient.normalWindow && kwinClient.transientFor === null) {
            // KWin opens it on the output under the pointer; niri opens it on the focused monitor
            const focused = this.desktopManager.outputForNewWindow(kwinClient);
            const output = focused === null ? undefined : Workspace.screens.find(screen => screen.name === focused);
            if (output !== undefined) {
                openOutput = output;
                outputName = focused;
                if (kwinClient.desktops.length === 1) {
                    kwinClient.desktops = [currentDesktopOn(output)];
                }
            }
        }
        if (!existing && !Clients.isPlasmaUi(kwinClient) && open.workspace !== undefined) {
            wantedDesktop = this.world.dynamicDesktops.findByName(open.workspace);
            if (wantedDesktop !== undefined && !(kwinClient.desktops.length === 1 && kwinClient.desktops[0] === wantedDesktop)) {
                kwinClient.desktops = [wantedDesktop];
            }
        }
        const slot = this.takeClosedSlot(kwinClient);
        const rememberedKey = !existing && slot === null && this.config.rememberColumnWidth && open.width === undefined && open.maximized === undefined ?
            ClientManager.rememberedColumnKey(kwinClient) : null;
        const rememberedColumn = rememberedKey === null ? undefined : this.rememberedColumns[rememberedKey];
        let constructState;
        let desktop;
        let widthBeforeMaximize;
        let tiling = false;
        if (kwinClient.dock) {
            constructState = () => new ClientState.Docked(this.world, kwinClient);
        }
        else if (Clients.isPlasmaUi(kwinClient)) {
            constructState = () => new ClientState.Shell();
        }
        else if (existing && this.restoredFloating.has(String(kwinClient.internalId))) {
            constructState = (client) => new ClientState.Floating(this.world, client, this.config, false);
        }
        else if (kwinClient.minimized &&
            Clients.canTileEver(kwinClient) &&
            this.windowRuleEnforcer.shouldTile(kwinClient, open) &&
            this.desktopManager.getDesktopForClient(kwinClient, outputName) !== undefined) {
            // an app that starts minimized (tray apps), or a window minimized before Kiri started or reloaded, stays
            // minimized and is tiled when it comes back
            constructState = (client) => new ClientState.TiledMinimized(this.world, client);
        }
        else if (Clients.canTileEver(kwinClient) &&
            this.windowRuleEnforcer.shouldTile(kwinClient, open) &&
            (desktop = this.desktopManager.getDesktopForClient(kwinClient, outputName)) !== undefined) {
            Clients.makeTileable(kwinClient);
            console.assert(Clients.canTileNow(kwinClient));
            tiling = true;
            constructState = (client) => {
                if (slot !== null) {
                    client.preferredWidth = slot.preferredWidth;
                }
                else if (!existing) {
                    const width = this.windowRuleEnforcer.getColumnWidth(kwinClient, desktop.tilingArea.width, open, desktop.profile);
                    if (open.maximized === true) {
                        // niri's open-maximized
                        widthBeforeMaximize = width ?? client.preferredWidth;
                        client.preferredWidth = desktop.tilingArea.width;
                    }
                    else if (width !== null) {
                        client.preferredWidth = width;
                        // niri: a window that opens full-screen gets the default width for when it leaves full-screen
                        if (kwinClient.fullScreen) {
                            client.holdDefaultWidthOnLeave();
                        }
                    }
                }
                const state = new ClientState.Tiled(this.world, client, desktop.grid, slot !== null && slot.grid === desktop.grid ? slot.placement : undefined);
                if (widthBeforeMaximize !== undefined) {
                    state.window.column.widthBeforeMaximize = widthBeforeMaximize;
                }
                if (rememberedColumn !== undefined) {
                    state.window.column.restoreWidth(rememberedColumn, true);
                    if (kwinClient.fullScreen) {
                        client.holdDefaultWidthOnLeave();
                    }
                }
                if (!existing && open.columnDisplay !== undefined && state.window.column.getWindowCount() === 1) {
                    state.window.column.setTabbed(open.columnDisplay === "tabbed");
                }
                if (!existing) {
                    const height = this.windowRuleEnforcer.getWindowHeight(kwinClient, desktop.tilingArea.height, open, desktop.profile);
                    if (height !== null) {
                        state.window.column.setFixedHeight(state.window, height, null);
                    }
                }
                return state;
            };
        }
        else {
            log("window not tiled:", JSON.stringify({
                caption: kwinClient.caption,
                resourceClass: kwinClient.resourceClass,
                pid: kwinClient.pid,
                fullScreen: kwinClient.fullScreen,
                reason: this.windowRuleEnforcer.whyNotTiled(kwinClient, open) || (desktop === undefined ? "no tiled desktop for it" : "unknown"),
            }));
            constructState = (client) => new ClientState.Floating(this.world, client, this.config, false, true);
        }
        if (slot !== null && !tiling) {
            // a dialog or popup of the closed app is not the window that comes back: the slot stays for it
            this.closedSlot = slot;
        }
        const stateOfRules = constructState;
        constructState = (client) => {
            client.ruleLimits = ClientManager.limitsOf(open); // before the layout reads them
            return stateOfRules(client);
        };
        const client = new ClientWrapper(kwinClient, constructState, this.findTransientFor(kwinClient), this.windowRuleEnforcer.initClientSignalManager(this.world, kwinClient));
        this.clientMap.set(kwinClient, client);
        if (existing) {
            const id = String(kwinClient.internalId);
            if (this.restoredManual.has(id)) {
                this.toggledManually.add(kwinClient);
            }
            const frame = this.restoredFrames.get(id);
            if (frame !== undefined) {
                this.floatingFrames.set(kwinClient, frame);
            }
        }
        if (slot !== null && tiling) {
            client.x11 = true;
        }
        else {
            queryX11Window(kwinClient, x11 => { client.x11 = x11; });
        }
        this.applyContinuousRules(client, this.windowRuleEnforcer.resolve(kwinClient));
        if (!existing && !(client.stateManager.getState() instanceof ClientState.Shell)) {
            this.applyOpenRules(client, open, wantedDesktop, openOutput);
            if (!Clients.isShellUi(kwinClient)) {
                KiriFocus.mark(kwinClient);
                if (Workspace.activeWindow === kwinClient) {
                    // KWin activates a new window before the script knows it, so the pointer goes to it now
                    KiriFocus.take(kwinClient);
                    requestCursorWarp();
                }
            }
        }
        if (slot !== null && tiling) {
            this.fillClosedSlot(slot, kwinClient, client);
        }
        if (!existing && Workspace.activeWindow === kwinClient) {
            // KWin activated it before the script heard of it
            this.desktopManager.setForcedOutput(null);
            const tiled = this.findTiledWindow(kwinClient);
            if (tiled !== null) {
                this.desktopManager.rememberFocusedOutput(tiled.column.grid.desktop.outputName);
            }
        }
    }
    // niri's open-fullscreen, open-maximized-to-edges, open-focused and default-floating-position
    applyOpenRules(client, open, wantedDesktop, openOutput) {
        const kwinClient = client.kwinClient;
        const state = client.stateManager.getState();
        if (Clients.isKiriSettings(kwinClient)) {
            this.placeSettingsWindow(client);
            return;
        }
        if (state instanceof ClientState.Floating && !Clients.keepsOwnPlace(kwinClient)) {
            // a floating window opens on the focused output too (niri), centered there unless a rule says where
            const area = Workspace.clientArea(0 /* ClientAreaOption.PlacementArea */, openOutput ?? kwinClient.output, openOutput !== undefined ? currentDesktopOn(openOutput) : Clients.getKwinDesktopApprox(kwinClient));
            let size = this.windowRuleEnforcer.getFloatingSize(kwinClient, area, open);
            if (size?.width === undefined && size?.height === undefined) {
                // no size from the rule: leave the window's own size and KWin's placement alone. At open the
                // size hints of a dialog that sizes itself (polkit) are still stale, and clamping to them cut off its bottom
                size = null;
            }
            const limits = client.ruleLimits;
            const limited = limits.minWidth > 0 || limits.minHeight > 0 || limits.maxWidth > 0 || limits.maxHeight > 0;
            const placedByRule = size !== null || open.floatingPosition !== undefined;
            if (placedByRule || (!kwinClient.skipTaskbar && (limited || openOutput !== undefined))) {
                const frame = kwinClient.frameGeometry;
                const fit = (value, minimum, maximum) => {
                    value = Math.max(1, Math.round(value));
                    return Math.max(maximum > 0 ? Math.min(value, Math.floor(maximum)) : value, Math.ceil(minimum));
                };
                const width = fit(size?.width ?? frame.width.round(), client.getMinWidth(), client.getMaxWidth());
                const height = fit(size?.height ?? frame.height.round(), client.getMinHeight(), client.getMaxHeight());
                let place;
                if (open.floatingPosition !== undefined) {
                    place = ClientManager.floatingPositionIn(area, open.floatingPosition, width, height);
                }
                else if (size !== null || openOutput !== undefined) {
                    place = ClientManager.centerInArea(area, width, height);
                }
                else {
                    place = { x: frame.x.round(), y: frame.y.round() };
                }
                client.place(place.x, place.y, width, height);
            }
        }
        if (state instanceof ClientState.Tiled) {
            if (open.fullscreen === true) {
                client.setFullScreen(true);
            }
            else if (open.fullscreen === false && kwinClient.fullScreen) {
                client.setFullScreen(false);
            }
            else if (open.maximizedToEdges === true) {
                client.setMaximize(true, true);
            }
        }
        this.applyOpenFocus(kwinClient, open, wantedDesktop);
    }
    // the settings window opens centered on the screen the pointer is on, above the other windows, and has the focus,
    // whatever the window rules and the floating settings say
    placeSettingsWindow(client) {
        const kwinClient = client.kwinClient;
        const output = Workspace.activeScreen;
        const area = Workspace.clientArea(0 /* ClientAreaOption.PlacementArea */, output, currentDesktopOn(output));
        const frame = kwinClient.frameGeometry;
        const width = Math.min(frame.width.round(), area.width);
        const height = Math.min(frame.height.round(), area.height);
        const place = ClientManager.centerInArea(area, width, height);
        client.place(place.x, place.y, width, height);
        kwinClient.keepAbove = true;
        KiriFocus.mark(kwinClient);
        activateWindow(kwinClient, "settings window");
    }
    // niri's open-focused; a window that opens on another desktop does not take the focus either
    applyOpenFocus(kwinClient, open, wantedDesktop) {
        if (kwinClient.dock) {
            return;
        }
        const elsewhere = wantedDesktop !== undefined && wantedDesktop !== currentDesktopOn(kwinClient.output);
        if (open.focused === true) {
            if (Workspace.activeWindow !== kwinClient) {
                KiriFocus.mark(kwinClient);
                activateWindow(kwinClient, "open-focused");
            }
        }
        else if (open.focused === false || elsewhere) {
            const previous = kwinClient === this.lastFocusedClient ? this.focusedBefore : this.lastFocusedClient;
            if (previous !== null && previous !== kwinClient && this.clientMap.has(previous) && !previous.minimized &&
                isOnShownDesktop(previous) && Workspace.activeWindow === kwinClient) {
                KiriFocus.mark(previous);
                activateWindow(previous, "open-focused false");
            }
        }
    }
    // niri's default-floating-position
    static floatingPositionIn(area, position, width, height) {
        const relativeTo = position.relativeTo ?? "top-left";
        let x = position.x;
        let y = position.y;
        if (relativeTo === "top-right" || relativeTo === "bottom-right" || relativeTo === "right") {
            x = area.width - width - x;
        }
        if (relativeTo === "bottom-left" || relativeTo === "bottom-right" || relativeTo === "bottom") {
            y = area.height - height - y;
        }
        if (relativeTo === "top" || relativeTo === "bottom") {
            x += area.width / 2 - width / 2;
        }
        if (relativeTo === "left" || relativeTo === "right") {
            y += area.height / 2 - height / 2;
        }
        return { x: Math.round(area.x + x), y: Math.round(area.y + y) };
    }
    static limitsOf(rules) {
        return {
            minWidth: rules.minWidth ?? 0,
            minHeight: rules.minHeight ?? 0,
            maxWidth: rules.maxWidth ?? 0,
            maxHeight: rules.maxHeight ?? 0,
        };
    }
    hasDynamicRules() {
        return this.windowRuleEnforcer.hasDynamicRules();
    }
    // niri's recompute_window_rules
    refreshRules(kwinClient) {
        if (kwinClient !== undefined) {
            const client = this.clientMap.get(kwinClient);
            if (client !== undefined) {
                this.applyContinuousRules(client, this.windowRuleEnforcer.resolve(kwinClient));
            }
            return;
        }
        for (const [key, client] of this.clientMap) {
            this.applyContinuousRules(client, this.windowRuleEnforcer.resolve(key));
        }
    }
    applyContinuousRules(client, rules) {
        if (client.stateManager.getState() instanceof ClientState.Shell) {
            return;
        }
        const limits = ClientManager.limitsOf(rules);
        const opacity = rules.opacity ?? null;
        const style = ClientManager.mergeLooks(this.layoutLookOf(client.kwinClient), rules.style);
        const key = JSON.stringify([limits, opacity, style]);
        if (key === client.rulesKey) {
            return;
        }
        client.rulesKey = key;
        const limitsChanged = JSON.stringify(limits) !== JSON.stringify(client.ruleLimits);
        client.ruleLimits = limits;
        client.setRuleOpacity(opacity);
        setWindowDecorations(String(client.kwinClient.internalId), style);
        if (limitsChanged) {
            const window = this.findTiledWindow(client.kwinClient);
            if (window !== null) {
                window.column.setWidth(window.column.getRegularWidth(), false, true);
                window.column.resizeWindows();
            }
        }
    }
    layoutLookOf(kwinClient) {
        const desktop = this.findTiledWindow(kwinClient)?.column.grid.desktop ?? this.desktopManager.getDesktopForClient(kwinClient);
        return desktop === undefined ? null : desktop.profile.look;
    }
    static mergeLooks(layout, rule) {
        if (layout === null) {
            return rule ?? null;
        }
        if (rule === null || rule === undefined) {
            return layout;
        }
        const merged = Object.assign({}, layout);
        for (const [key, value] of Object.entries(rule)) {
            const base = merged[key];
            merged[key] = typeof value === "object" && value !== null && typeof base === "object" ? Object.assign({}, base, value) : value;
        }
        return merged;
    }
    toggleRuleOpacity(kwinClient) {
        this.clientMap.get(kwinClient)?.toggleRuleOpacity();
    }
    // niri's center_preferring_top_left_in_area
    static centerInArea(area, width, height) {
        return {
            x: Math.round(area.x + Math.max((area.width - width) / 2, 0)),
            y: Math.round(area.y + Math.max((area.height - height) / 2, 0)),
        };
    }
    centerFloatingClient(kwinClient) {
        const client = this.clientMap.get(kwinClient);
        if (client === undefined || !this.isFloating(kwinClient)) {
            return;
        }
        const area = Workspace.clientArea(0 /* ClientAreaOption.PlacementArea */, kwinClient.output, Clients.getKwinDesktopApprox(kwinClient));
        const frame = kwinClient.frameGeometry;
        const width = frame.width.round();
        const height = frame.height.round();
        const { x, y } = ClientManager.centerInArea(area, width, height);
        client.place(x, y, width, height);
    }
    fillClosedSlot(slot, kwinClient, client) {
        this.remapTimer.stop();
        this.world.releaseArrangeHold();
        const window = this.findTiledWindow(kwinClient);
        if (window === null) {
            return;
        }
        if (slot.fullScreen) {
            client.windowedFullScreen = slot.windowedFullScreen;
            client.setFullScreen(true);
        }
        else if (slot.maximizedMode !== 0 /* MaximizedMode.Unmaximized */) {
            client.setMaximize(slot.maximizedMode === 2 /* MaximizedMode.Horizontally */ || slot.maximizedMode === 3 /* MaximizedMode.Maximized */, slot.maximizedMode === 1 /* MaximizedMode.Vertically */ || slot.maximizedMode === 3 /* MaximizedMode.Maximized */);
        }
        if (slot.viewRestoreOffset !== null) {
            window.column.grid.setViewRestoreOffset(window.column, slot.viewRestoreOffset);
        }
        if (slot.focused) {
            window.focus();
            window.column.grid.desktop.setScroll(slot.scrollX, true);
        }
    }
    takeClosedSlot(kwinClient) {
        const slot = this.closedSlot;
        if (slot === null) {
            return null;
        }
        if (Date.now() - slot.time > remapHoldMs) {
            this.expireClosedSlot();
            return null;
        }
        if (slot.pid !== kwinClient.pid || slot.resourceClass !== kwinClient.resourceClass) {
            return null;
        }
        this.closedSlot = null;
        return slot;
    }
    hasClosedSlot() {
        return this.closedSlot !== null;
    }
    expireClosedSlot() {
        const slot = this.closedSlot;
        this.closedSlot = null;
        this.remapTimer.stop();
        this.world.releaseArrangeHold();
        if (slot === null) {
            return;
        }
        const grid = slot.grid;
        if (slot.focused && this.focusCounter === slot.focusCounter) {
            // the column that got the focus on the way may never have had a focused window of its own
            const target = grid.getLastFocusedWindow() ?? grid.getLastFocusedColumn()?.getWindowToFocus() ?? null;
            if (target !== null) {
                target.focus();
            }
        }
        grid.desktop.autoAdjustScroll();
    }
    rememberClosed(kwinClient, client, kwinPicked) {
        // the window's own tile: for a dialog, findTiledWindow hands back the parent, which stays
        const state = client.stateManager.getState();
        const window = state instanceof ClientState.Tiled ? state.window : null;
        const now = Date.now();
        if (window === null || !client.x11 || kwinClient.pid <= 0 || kwinClient.resourceClass === "" ||
            !(kwinClient.fullScreen || client.fullScreenSeen || (client.getMaximizedMode() ?? 0 /* MaximizedMode.Unmaximized */) !== 0 /* MaximizedMode.Unmaximized */ ||
                client.maximizedSeen || now - client.createdAt < remapRecentMs)) {
            return false;
        }
        if (this.closedSlot !== null) {
            this.expireClosedSlot();
        }
        const column = window.column;
        const grid = column.grid;
        const desktop = grid.desktop;
        const scrollBefore = grid.getScrollBeforeFocusLeft(column);
        const focused = kwinClient === this.lastFocusedClient || kwinPicked || scrollBefore !== null;
        this.closedSlot = {
            pid: kwinClient.pid,
            resourceClass: kwinClient.resourceClass,
            time: now,
            placement: {
                column: column.getWindowCount() > 1 ? column : null,
                after: column.getAboveWindow(window),
                leftColumn: grid.getLeftColumn(column),
            },
            preferredWidth: client.preferredWidth,
            fullScreen: kwinClient.fullScreen,
            windowedFullScreen: client.windowedFullScreen,
            maximizedMode: client.getMaximizedMode() ?? 0 /* MaximizedMode.Unmaximized */,
            viewRestoreOffset: grid.getViewRestoreOffset(column),
            focused: focused,
            grid: grid,
            scrollX: scrollBefore ?? desktop.getScrollX(),
            focusCounter: this.focusCounter,
        };
        return true;
    }
    removeClient(kwinClient, passFocus, mayReturn = false) {
        if (!this.hasClient(kwinClient)) {
            return;
        }
        const client = this.clientMap.get(kwinClient);
        if (client === undefined) {
            return;
        }
        if (this.gestureDragState !== null && this.gestureDragState.client === client) {
            this.gestureDragAbandon(this.gestureDragState);
        }
        if (this.overviewDragSlot !== null && this.overviewDragSlot.client === client) {
            this.overviewDragSlot = null; // a window that closed while it was held must not be put back
        }
        // KWin may have dropped the focus already; a neighbour must get it
        const focusLost = Workspace.activeWindow === null || Workspace.activeWindow === kwinClient;
        // KWin's own pick right before the close is reported does not count, only a click does
        const kwinPicked = this.focusedBefore === kwinClient && !this.lastActivationByKiri && Date.now() - this.lastActivationTime < ClientManager.kwinPickMs;
        if (kwinClient !== this.lastFocusedClient && !focusLost && !kwinPicked) {
            passFocus = 0 /* FocusPassing.Type.None */;
        }
        if (kwinPicked) {
            const window = this.findTiledWindow(kwinClient);
            if (window !== null) {
                window.column.onWindowFocused(window);
            }
        }
        // like niri, the topmost floating window that is left gets the focus, else the tiling layer's active window
        const floatingFocusLost = this.isUserFloating(kwinClient) && (kwinClient === this.lastFocusedClient || kwinPicked);
        const closedStamp = this.focusStamps.get(kwinClient) ?? Infinity;
        const floatingDesktop = floatingFocusLost ? this.desktopManager.getDesktopForClient(kwinClient) : undefined;
        const shellClosed = this.lastShellFocused === kwinClient;
        if (shellClosed) {
            this.lastShellFocused = null;
        }
        if (!client.scriptStopping && !client.reloading) {
            this.rememberColumnWidth(kwinClient);
        }
        const held = mayReturn && this.rememberClosed(kwinClient, client, kwinPicked);
        Grid.closingWindow = true;
        try {
            client.destroy(held ? 0 /* FocusPassing.Type.None */ : passFocus);
        }
        finally {
            Grid.closingWindow = false;
            // the window is gone from KWin whatever went wrong: no stale entry
            this.clientMap.delete(kwinClient);
        }
        this.toggledManually.delete(kwinClient);
        this.focusStamps.delete(kwinClient);
        this.marks = this.marks.filter(marked => marked !== kwinClient);
        this.floatingFrames.delete(kwinClient);
        this.floatingPresetIndex.width.delete(kwinClient);
        this.floatingPresetIndex.height.delete(kwinClient);
        this.floatingFocusOrder = this.floatingFocusOrder.filter(c => c !== kwinClient);
        setVisualPosition(String(kwinClient.internalId), null);
        if (shellClosed) {
            this.returnFocusFromShell();
        }
        if (floatingFocusLost) {
            this.focusAfterFloatingClose(kwinClient, floatingDesktop, kwinPicked, closedStamp);
        }
        if (held) {
            const slot = this.closedSlot;
            slot.grid.desktop.setScroll(slot.scrollX, true);
            this.world.holdArrange();
            this.remapTimer.run();
        }
    }
    // KRunner or a panel popup is gone: the focus goes back to the app window that had it, never a warp
    returnFocusFromShell() {
        const active = Workspace.activeWindow;
        const now = Date.now();
        if (active === null) {
            this.shellReturnUntil = now + ClientManager.kwinPickMs;
        }
        else if (!Clients.isShellUi(active) && active === this.lastFocusedClient && !this.lastActivationByKiri &&
            now - this.lastActivationTime < ClientManager.kwinPickMs && !this.isNewClient(active)) {
            this.shellReturnUntil = now + ClientManager.kwinPickMs;
        }
        else {
            return;
        }
        this.activateShellReturn(active);
    }
    isNewClient(kwinClient) {
        const client = this.clientMap.get(kwinClient);
        return client === undefined || Date.now() - client.createdAt < 1000;
    }
    activateShellReturn(active) {
        if (overviewActive()) {
            return;
        }
        // like niri, the focus goes back to the layout's active window; not while KWin shows the desktop (the
        // activation would end Peek at Desktop), KWin is asked once
        queryShowingDesktop(showing => {
            if (showing || overviewActive()) {
                return;
            }
            const previous = this.lastFocusedClient;
            const target = previous !== null && this.clientMap.has(previous) && !previous.minimized &&
                isOnShownDesktop(previous) ? previous : null;
            if (target !== null && target !== active) {
                activateWindow(target, "shell-return");
            }
        });
    }
    focusAfterFloatingClose(kwinClient, desktop, kwinPicked, closedStamp) {
        const parent = kwinClient.transientFor;
        if (parent !== null && this.clientMap.has(parent) && !parent.minimized && isOnShownDesktop(parent)) {
            KiriFocus.mark(parent);
            activateWindow(parent, "client-manager");
            requestCursorWarp();
            return;
        }
        const stack = Workspace.stackingOrder;
        let topmost = null;
        let topIndex = -1;
        for (const other of this.clientMap.keys()) {
            const index = stack.indexOf(other);
            if (index > topIndex && this.isFloatingOnCurrentDesktop(other)) {
                topmost = other;
                topIndex = index;
            }
        }
        if (topmost !== null) {
            KiriFocus.mark(topmost);
            activateWindow(topmost, "client-manager");
        }
        else {
            let window = desktop === undefined ? null : desktop.grid.getLastFocusedWindow();
            if (kwinPicked && desktop !== undefined) {
                // KWin's pick already moved the grid's focus: the window focused before the floating one goes back
                let bestStamp = -1;
                for (const [other, restamped] of this.focusStamps) {
                    // KWin's pick got a new stamp when it was activated: its old one counts
                    const stamp = other === this.lastFocusedClient ? this.lastPickStamp : restamped;
                    const candidate = this.findTiledWindow(other);
                    if (candidate !== null && candidate.column.grid === desktop.grid && stamp < closedStamp && stamp > bestStamp) {
                        window = candidate;
                        bestStamp = stamp;
                    }
                }
            }
            if (window === null) {
                return;
            }
            window.client.focus();
        }
        requestCursorWarp();
    }
    findTransientFor(kwinClient) {
        if (!kwinClient.transient || kwinClient.transientFor === null) {
            return null;
        }
        const transientFor = this.clientMap.get(kwinClient.transientFor);
        if (transientFor === undefined) {
            return null;
        }
        return transientFor;
    }
    // a floating window that is hidden or minimized (Yakuake) hands the focus on like a closed one
    floatingMinimized(kwinClient) {
        if (!this.clientMap.has(kwinClient) || !this.isUserFloating(kwinClient)) {
            return;
        }
        const kwinPicked = this.focusedBefore === kwinClient && !this.lastActivationByKiri && Date.now() - this.lastActivationTime < ClientManager.kwinPickMs;
        if (kwinClient !== this.lastFocusedClient && !kwinPicked) {
            return;
        }
        const closedStamp = this.focusStamps.get(kwinClient) ?? Infinity;
        const desktop = this.desktopManager.getDesktopForClient(kwinClient);
        this.focusAfterFloatingClose(kwinClient, desktop, kwinPicked, closedStamp);
    }
    minimizeClient(kwinClient) {
        const client = this.clientMap.get(kwinClient);
        if (client === undefined) {
            return;
        }
        if (client.stateManager.getState() instanceof ClientState.Tiled) {
            const passFocus = kwinClient === this.lastFocusedClient ? 1 /* FocusPassing.Type.Immediate */ : 0 /* FocusPassing.Type.None */;
            const window = this.findTiledWindow(kwinClient);
            const savedWidth = window === null ? null : window.column.captureWidth();
            const slot = window === null ? null : {
                grid: window.column.grid,
                placement: {
                    column: window.column.getWindowCount() > 1 ? window.column : null,
                    after: window.column.getAboveWindow(window),
                    leftColumn: window.column.grid.getLeftColumn(window.column),
                    atStart: window.column.grid.getLeftColumn(window.column) === null,
                },
            };
            // a maximized window in the grid is maximized again when it comes back
            const mode = client.getMaximizedMode() ?? 0 /* MaximizedMode.Unmaximized */;
            const maximized = this.config.tileMaximized && mode !== 0 /* MaximizedMode.Unmaximized */ ? mode : null;
            client.stateManager.setState(() => new ClientState.TiledMinimized(this.world, client, slot, maximized, savedWidth), passFocus);
        }
    }
    // `floating` is niri's move_.is_floating: the window stays opaque, shows no insert hint and drops as floating
    floatForDrag(client, floating = false) {
        this.floatDragged(client, floating);
    }
    // a tiled window that has not yet travelled 256 px: `start` takes it out of the grid right away
    setDragPending(client, start) {
        this.dragPending = start === null ? null : { client: client, start: start };
    }
    // niri's move grab: the other mouse button toggles floating during a drag
    toggleDragFloating() {
        const pending = this.dragPending;
        if (pending !== null) {
            if (this.config.untileOnDrag) {
                pending.start();
            }
            return;
        }
        const drag = this.drag;
        if (drag === null || !this.config.dropToTile || !this.config.untileOnDrag) {
            return;
        }
        if (drag.floating && !Clients.canTileEver(drag.client.kwinClient)) {
            return;
        }
        drag.floating = !drag.floating;
        drag.apply();
    }
    floatingDragStarted(client) {
        if (this.drag !== null || !this.config.dropToTile) {
            return;
        }
        this.startDrag(client, true);
    }
    floatDragged(client, floating = false) {
        const kwinClient = client.kwinClient;
        setVisualPosition(String(kwinClient.internalId), null);
        setInsertHint(null, String(kwinClient.internalId));
        if (!(client.stateManager.getState() instanceof ClientState.Floating)) {
            // niri never shows a title bar while dragging
            client.keepTitlebarHidden = true;
            try {
                client.stateManager.setState(() => new ClientState.Floating(this.world, client, this.config, false), 0 /* FocusPassing.Type.None */);
            }
            finally {
                client.keepTitlebarHidden = false;
            }
        }
        this.startDrag(client, floating);
    }
    startDrag(client, floating) {
        this.lastInsert = null;
        const kwinClient = client.kwinClient;
        const opacityBefore = kwinClient.opacity;
        const fadedByEffect = canParkWindows();
        const id = String(kwinClient.internalId);
        const manager = new SignalManager();
        let edgeScroll = null;
        const drag = { client: client, floating: floating, apply: () => { } };
        const update = () => this.world.do(() => this.updateInsertHint(kwinClient));
        const stopEdgeScroll = () => {
            edgeScroll?.stop();
            edgeScroll = null;
        };
        drag.apply = () => {
            if (drag.floating) {
                stopEdgeScroll();
                setInsertHint(null);
                if (!fadedByEffect) {
                    kwinClient.opacity = opacityBefore;
                }
                this.restoreFloatingSize(client);
                return;
            }
            if (!fadedByEffect) {
                kwinClient.opacity = ClientManager.dragOpacity;
            }
            if (edgeScroll === null && this.config.dropToTile) {
                // niri's dnd-edge-view-scroll
                edgeScroll = new DndEdgeScroll(this.config, () => Workspace.cursorPos, () => this.desktopManager.getDesktopForClient(kwinClient), update);
                edgeScroll.start();
            }
            setInsertHint(null, id);
            if (this.config.dropToTile) {
                update();
            }
        };
        this.drag = drag;
        if (!floating) {
            drag.apply();
        }
        manager.connect(kwinClient.frameGeometryChanged, () => {
            // this runs for every pointer move (up to one a millisecond) and a move changes no layout, so only the hint
            // is worked out again, without the world update that lays out every desktop
            if (this.config.dropToTile && !drag.floating) {
                this.updateInsertHint(kwinClient);
            }
        });
        manager.connect(kwinClient.interactiveMoveResizeFinished, () => {
            stopEdgeScroll();
            manager.destroy();
            if (this.drag === drag) {
                this.drag = null;
            }
            if (!fadedByEffect) {
                kwinClient.opacity = opacityBefore;
            }
            setInsertHint(null);
            if (this.config.dropToTile && !drag.floating) {
                this.world.do(() => this.dropTile(kwinClient));
            }
            if (!(client.stateManager.getState() instanceof ClientState.Tiled)) {
                client.restoreTitlebar();
            }
        });
    }
    restoreFloatingSize(client) {
        const kwinClient = client.kwinClient;
        const saved = this.floatingFrames.get(kwinClient);
        if (saved === undefined) {
            return;
        }
        const frame = kwinClient.frameGeometry;
        const cursor = Workspace.cursorPos;
        const ratioX = frame.width > 0 ? (cursor.x - frame.x) / frame.width : 0.5;
        const ratioY = frame.height > 0 ? (cursor.y - frame.y) / frame.height : 0.5;
        client.place(Math.round(cursor.x - ratioX * saved.width), Math.round(cursor.y - ratioY * saved.height), saved.width, saved.height);
    }
    insertTarget(desktop, columns, cursor, previous = null) {
        if (columns.length === 0) {
            return { column: 0, tile: null, rect: null };
        }
        const grid = desktop.grid;
        const gap = grid.config.gapsInnerHorizontal;
        const gapV = grid.config.gapsInnerVertical;
        const area = desktop.tilingArea;
        const offsetX = area.x - desktop.getScrollX();
        const xs = columns.map(column => column.getLeft() + offsetX - gap / 2);
        xs.push(columns[columns.length - 1].getRight() + offsetX + gap / 2);
        const hysteresis = ClientManager.insertHysteresis;
        const columnGapDistance = (i) => Math.abs(xs[i] - cursor.x) - (previous !== null && previous.tile === null && previous.column === i ? hysteresis : 0);
        const tileGapDistance = (column, tile, distance) => distance - (previous !== null && previous.tile === tile && previous.column === column ? hysteresis : 0);
        let closest = 0;
        for (let i = 1; i < xs.length; i++) {
            if (columnGapDistance(i) < columnGapDistance(closest)) {
                closest = i;
            }
        }
        let columnIndex = -1;
        for (let i = 0; i < columns.length; i++) {
            if (cursor.x >= xs[i]) {
                columnIndex = i;
            }
        }
        let tileGap = null;
        if (columnIndex >= 0 && cursor.x < xs[columns.length]) {
            const windows = columns[columnIndex].getWindows();
            if (columns[columnIndex].isTabbed()) {
                const active = columns[columnIndex].getWindowToFocus();
                const index = windows.indexOf(active);
                const top = active.client.kwinClient.frameGeometry.y - gapV / 2;
                const bottom = top + active.height + gapV;
                const topDistance = tileGapDistance(columnIndex, index, Math.abs(top - cursor.y));
                const bottomDistance = tileGapDistance(columnIndex, index + 1, Math.abs(bottom - cursor.y));
                tileGap = topDistance <= bottomDistance ?
                    { windowIndex: index, distance: topDistance, y: top + gapV / 2 } :
                    { windowIndex: index + 1, distance: bottomDistance, y: bottom - gapV / 2 };
            }
            else {
                let y = area.y - gapV / 2;
                for (let j = 0; j <= windows.length; j++) {
                    const distance = tileGapDistance(columnIndex, j, Math.abs(y - cursor.y));
                    if (tileGap === null || distance < tileGap.distance) {
                        tileGap = { windowIndex: j, distance: distance, y: y + gapV / 2 };
                    }
                    if (j < windows.length) {
                        y += windows[j].height + gapV;
                    }
                }
            }
        }
        const columnDistance = columnGapDistance(closest);
        if (tileGap !== null && columnDistance > tileGap.distance) {
            // like niri's insert_hint_area: 150 px tall at the top or bottom of a column, 300 px between windows
            const column = columns[columnIndex];
            const count = column.getWindows().length;
            const x = column.getLeft() + offsetX;
            const w = column.getWidth();
            let h = 150, y = tileGap.y;
            if (tileGap.windowIndex === 0) {
            }
            else if (tileGap.windowIndex === count) {
                y = tileGap.y - 150 - gapV;
                if (column.isTabbed()) {
                    y = tileGap.y + gapV / 2 - 150;
                }
            }
            else {
                h = 300;
                y = tileGap.y - gapV / 2 - 150;
            }
            return { column: columnIndex, tile: tileGap.windowIndex, rect: { x: x, y: y, width: w, height: h } };
        }
        const gapsOuter = gapV;
        let hx = xs[closest] + gap / 2 - 150 - gap / 2;
        if (closest === 0) {
            hx = xs[0] + gap / 2 - 300 - gap;
        }
        else if (closest === columns.length) {
            hx = xs[closest] + gap / 2;
        }
        return { column: closest, tile: null, rect: { x: hx, y: area.y + gapsOuter, width: 300, height: area.height - gapsOuter * 2 } };
    }
    updateInsertHint(kwinClient) {
        const client = this.clientMap.get(kwinClient);
        if (client === undefined || !(client.stateManager.getState() instanceof ClientState.Floating)) {
            setInsertHint(null, String(kwinClient.internalId));
            return;
        }
        const desktop = this.desktopManager.getDesktopForClient(kwinClient);
        if (desktop === undefined) {
            setInsertHint(null, String(kwinClient.internalId));
            return;
        }
        const target = this.insertTarget(desktop, desktop.grid.getColumns(), Workspace.cursorPos, this.lastInsert);
        this.lastInsert = target === null ? null : { column: target.column, tile: target.tile };
        setInsertHint(target === null ? null : target.rect, String(kwinClient.internalId));
    }
    dropTile(kwinClient) {
        const client = this.clientMap.get(kwinClient);
        if (client === undefined || !(client.stateManager.getState() instanceof ClientState.Floating) || !Clients.canTileEver(kwinClient)) {
            return;
        }
        const desktop = this.desktopManager.getDesktopForClient(kwinClient);
        if (desktop === undefined) {
            return;
        }
        const grid = desktop.grid;
        const columns = grid.getColumns();
        const target = this.insertTarget(desktop, columns, Workspace.cursorPos, this.lastInsert);
        this.tileClient(client, grid);
        const window = this.findTiledWindow(kwinClient);
        if (window === null || target === null || columns.length === 0) {
            return;
        }
        if (target.tile !== null) {
            const column = columns[target.column];
            const above = column.getWindows()[target.tile - 1] ?? null;
            window.moveToColumn(column, true, 0 /* FocusPassing.Type.None */, above);
        }
        else {
            grid.moveColumn(window.column, target.column === 0 ? null : columns[target.column - 1]);
        }
        window.focus();
    }
    // The point that picks the drop target. The window's centre, pushed ahead in the direction it was carried by up to a
    // third of its width (eased in over the first half width of travel, so nothing jumps): the target gap flips once the
    // window's front has covered a third of the next column, so one moderate swipe moves it one column.
    gestureDragCursor(drag) {
        const width = drag.startFrame.width;
        const travel = drag.x - drag.startX;
        const lead = width > 0 ? Math.max(-1, Math.min(1, travel / (width / 2))) * width * ClientManager.GESTURE_DROP_LEAD : 0;
        return { x: drag.x + lead, y: drag.y };
    }
    gestureDragUpdate(id, dx, dy) {
        if (id === this.gestureDragIgnored) {
            return;
        }
        let drag = this.gestureDragState;
        if (drag !== null && drag.id === id && !this.gestureDragCarries(drag)) {
            // the carried window is gone (closed) or no longer in its place in the grid: the rest of this swipe does nothing
            this.gestureDragAbandon(drag);
            return;
        }
        if (drag !== null && drag.id !== id) {
            log(`gesture drag: a new swipe (${id}) began while ${drag.id} was running, the old one is ended (it stays where it is)`);
            this.gestureDragFinish(true);
            drag = null;
        }
        if (drag === null) {
            drag = this.gestureDragStart(id);
            if (drag === null) {
                this.gestureDragIgnored = id;
                return;
            }
        }
        drag.x += dx;
        drag.y += dy;
        // the effect paints the window under the fingers (a floating one too: it is put where it was dropped on the release,
        // so nothing jumps between the effect's picture and a move of the real window)
        if (drag.window !== null) {
            this.updateGestureHint(drag);
        }
        this.gestureDragEdge(drag, Date.now());
    }
    gestureDragCarries(drag) {
        const kwinClient = drag.client.kwinClient;
        return this.clientMap.get(kwinClient) === drag.client && (drag.window === null || this.findTiledWindow(kwinClient) === drag.window);
    }
    // the carried window closed or was tiled or floated by something else: the drag ends, and the fingers' remaining
    // updates (until the swipe ends) are ignored
    gestureDragAbandon(drag) {
        if (this.gestureDragState !== drag) {
            return;
        }
        this.gestureDragState = null;
        this.gestureDragIgnored = drag.id;
        drag.edgeScroll?.stop();
        drag.edgeTimer?.stop();
        drag.edgeTimer?.destroy();
        setInsertHint(null);
    }
    // Dragged past the top or bottom edge of the screen and held there, the window goes to the neighbouring desktop and the
    // view follows it; the fingers carry it on there. It must come back inside before the next desktop.
    gestureDragEdge(drag, now) {
        const kwinClient = drag.client.kwinClient;
        const kwinDesktop = drag.window !== null ? drag.window.column.grid.desktop.kwinDesktop : Clients.getKwinDesktopApprox(kwinClient);
        const area = Workspace.clientArea(4 /* ClientAreaOption.FullScreenArea */, kwinClient.output, kwinDesktop);
        const step = drag.y < area.y - ClientManager.GESTURE_EDGE_MARGIN ? -1 : (drag.y > area.y + area.height + ClientManager.GESTURE_EDGE_MARGIN ? 1 : 0);
        if (step === 0) {
            drag.edgeSince = null;
            drag.edgeArmed = true;
            return;
        }
        if (!drag.edgeArmed) {
            return;
        }
        if (drag.edgeSince === null || drag.edgeStep !== step) {
            drag.edgeSince = now;
            drag.edgeStep = step;
            drag.edgeTimer?.run();
            return;
        }
        if (now - drag.edgeSince < ClientManager.GESTURE_EDGE_DWELL) {
            return;
        }
        const index = Workspace.desktops.indexOf(kwinDesktop);
        const target = Workspace.desktops[index + step];
        drag.edgeSince = null;
        if (index < 0 || target === undefined) {
            return;
        }
        drag.edgeArmed = false;
        drag.moved = true;
        const output = kwinClient.output;
        if (drag.origin === null) {
            // where the window came from, for a cancel
            const window = drag.window;
            const column = window?.column ?? null;
            const columns = column?.grid.getColumns() ?? [];
            const index = column === null ? -1 : columns.indexOf(column);
            const windows = column?.getWindows() ?? [];
            drag.origin = {
                kwinDesktop: kwinDesktop,
                column: column,
                grid: column?.grid ?? null,
                leftColumn: index > 0 ? columns[index - 1] : null,
                above: window === null ? null : (windows[windows.indexOf(window) - 1] ?? null),
                alone: windows.length === 1,
            };
        }
        if (!this.gestureDragMove(drag, target)) {
            return;
        }
        gotoDesktop(target, "gesture-drag", output);
        if (drag.window !== null) {
            drag.window.focus();
            this.updateGestureHint(drag);
        }
        else {
            // the switch may have made KWin pick another window or another desktop for this one: it is put where the fingers took it
            if (kwinClient.desktops.length !== 1 || kwinClient.desktops[0] !== target) {
                log("gesture drag: the floating window was not on the next desktop after the switch, moved again");
                kwinClient.desktops = [target];
            }
            activateWindow(kwinClient, "gesture-drag");
        }
    }
    // the carried window goes to the desktop target (the view is switched by whoever calls this); false when it is there already
    gestureDragMove(drag, target) {
        const kwinClient = drag.client.kwinClient;
        if (drag.window === null) {
            if (kwinClient.desktops.length === 1 && kwinClient.desktops[0] === target) {
                return false;
            }
            kwinClient.desktops = [target];
            return true;
        }
        const window = drag.window;
        const newDesktop = this.desktopManager.getDesktopInCurrentActivity(target, window.column.grid.desktop.outputName);
        if (newDesktop === undefined || newDesktop.grid === window.column.grid) {
            return false;
        }
        const newGrid = newDesktop.grid;
        if (window.column.getWindowCount() === 1) {
            window.column.moveToGrid(newGrid, newGrid.getLastFocusedColumn() ?? newGrid.getLastColumn());
        }
        else {
            const newColumn = new Column(newGrid, newGrid.getLastFocusedColumn() ?? newGrid.getLastColumn());
            window.moveToColumn(newColumn, true, 0 /* FocusPassing.Type.None */);
            kwinClient.desktops = [target];
        }
        return true;
    }
    // The view went to another desktop while the fingers still carry a window (a desktop shortcut, the pager): the window
    // goes along and stays under the fingers, like a window held with the mouse; letting go drops it on that desktop.
    gestureDragFollowDesktop(current, output) {
        const drag = this.gestureDragState;
        if (drag === null || current === undefined) {
            return;
        }
        const kwinClient = drag.client.kwinClient;
        if (!this.gestureDragCarries(drag)) {
            this.gestureDragAbandon(drag);
            return;
        }
        if (output !== undefined && output !== kwinClient.output) {
            return;
        }
        if (!this.gestureDragMove(drag, current)) {
            return;
        }
        log("gesture drag: the view switched desktops, the carried window goes along");
        drag.moved = true;
        drag.edgeSince = null;
        if (drag.window !== null) {
            drag.window.focus();
            this.updateGestureHint(drag);
        }
        else {
            activateWindow(kwinClient, "gesture-drag");
        }
    }
    gestureDragStart(id) {
        const active = Workspace.activeWindow;
        if (active === null || active.desktopWindow) {
            return null;
        }
        const client = this.clientMap.get(active);
        if (client === undefined) {
            return null;
        }
        const frame = active.frameGeometry;
        const drag = {
            id: id,
            client: client,
            window: null,
            startFrame: Qt.rect(frame.x, frame.y, frame.width, frame.height),
            startX: frame.x + frame.width / 2,
            startY: frame.y + frame.height / 2,
            x: frame.x + frame.width / 2,
            y: frame.y + frame.height / 2,
            edgeScroll: null,
            edgeTimer: null,
            edgeSince: null,
            edgeStep: 0,
            edgeArmed: true,
            moved: false,
            origin: null,
        };
        let ticking = false; // the test mock fires a timer at once when it is restarted
        drag.edgeTimer = new Delayer(ClientManager.GESTURE_EDGE_DWELL / 2, () => {
            if (ticking || this.gestureDragState !== drag) {
                return;
            }
            ticking = true;
            try {
                this.world.do(() => this.gestureDragEdge(drag, Date.now()));
                if (drag.edgeSince !== null) {
                    drag.edgeTimer?.run();
                }
            }
            finally {
                ticking = false;
            }
        });
        const state = client.stateManager.getState();
        if (state instanceof ClientState.Tiled) {
            const window = this.findTiledWindow(active);
            if (window === null) {
                return null;
            }
            drag.window = window;
            const desktop = window.column.grid.desktop;
            drag.edgeScroll = new DndEdgeScroll(this.config, () => ({ x: drag.x, y: drag.y }), () => this.desktopManager.getDesktopForClient(active), () => this.world.do(() => this.updateGestureHint(drag)));
            if (desktop === undefined) {
                return null;
            }
            drag.edgeScroll.start();
        }
        else if (!(state instanceof ClientState.Floating) || active.fullScreen) {
            return null;
        }
        this.gestureDragState = drag;
        swipeCall("drag", { id: id, ok: true, w: String(active.internalId) });
        return drag;
    }
    updateGestureHint(drag) {
        const window = drag.window;
        if (window === null) {
            return;
        }
        const kwinClient = window.client.kwinClient;
        const desktop = window.column.grid.desktop;
        if (desktop === undefined) {
            setInsertHint(null, String(kwinClient.internalId));
            return;
        }
        const target = this.insertTarget(desktop, desktop.grid.getColumns(), this.gestureDragCursor(drag));
        setInsertHint(target === null ? null : target.rect, String(kwinClient.internalId));
    }
    // the fingers let go. A touchpad cancel (a finger lifted early, the finger count changed) is a release as well: the window
    // stays where the fingers carried it, on the desktop it was carried to.
    gestureDragFinish(cancelled) {
        log(`gesture drag: end (cancelled=${cancelled})`);
        const drag = this.gestureDragState;
        this.gestureDragState = null;
        if (drag === null) {
            return;
        }
        drag.edgeScroll?.stop();
        drag.edgeTimer?.stop();
        drag.edgeTimer?.destroy();
        setInsertHint(null);
        if (!this.gestureDragCarries(drag)) {
            return;
        }
        const window = drag.window;
        if (window === null) {
            // a floating window is put where the fingers carried it, the picture of the effect settles into that
            {
                const frame = drag.startFrame;
                const kwinClient = drag.client.kwinClient;
                const area = Workspace.clientArea(4 /* ClientAreaOption.FullScreenArea */, kwinClient.output, Clients.getKwinDesktopApprox(kwinClient));
                const cx = Math.max(area.x, Math.min(drag.x, area.x + area.width));
                const cy = Math.max(area.y, Math.min(drag.y, area.y + area.height));
                kwinClient.frameGeometry = Qt.rect(Math.round(frame.x + cx - drag.startX), Math.round(frame.y + cy - drag.startY), frame.width, frame.height);
            }
            return;
        }
        if (!drag.moved && Math.hypot(drag.x - drag.startX, drag.y - drag.startY) < ClientManager.GESTURE_DROP_MIN) {
            return;
        }
        const desktop = window.column.grid.desktop; // where the window is now: a shortcut may have sent it to another grid
        if (desktop === undefined || this.findTiledWindow(window.client.kwinClient) !== window) {
            return;
        }
        const columns = desktop.grid.getColumns();
        const target = this.insertTarget(desktop, columns, this.gestureDragCursor(drag));
        if (target === null || columns.length === 0) {
            return;
        }
        this.placeWindow(window, desktop, columns, target);
    }
    gestureDragEnded() {
        this.gestureDragIgnored = -1;
    }
    // the window goes where the insert target says: into the column above or below a window of it, or into a column of its own at the gap
    placeWindow(window, desktop, columns, target) {
        const grid = desktop.grid;
        const column = window.column;
        if (target.tile !== null) {
            const targetColumn = columns[target.column];
            const windows = targetColumn.getWindows();
            if (targetColumn === column) {
                const index = windows.indexOf(window);
                const wanted = target.tile > index ? target.tile - 1 : target.tile;
                for (let i = index; i > wanted; i--) {
                    column.moveWindowUp(window);
                }
                for (let i = index; i < wanted; i++) {
                    column.moveWindowDown(window);
                }
            }
            else {
                const above = windows[target.tile - 1] ?? null;
                window.moveToColumn(targetColumn, true, 0 /* FocusPassing.Type.None */, above);
            }
        }
        else {
            const after = target.column === 0 ? null : columns[target.column - 1];
            if (column.getWindowCount() > 1) {
                const newColumn = new Column(grid, column);
                newColumn.setWidth(column.getRegularWidth(), false);
                window.moveToColumn(newColumn, true, 0 /* FocusPassing.Type.None */);
                if (after !== column) {
                    grid.moveColumn(newColumn, after);
                }
            }
            else if (after !== column && columns[target.column] !== column) {
                grid.moveColumn(column, after);
            }
        }
        window.focus();
        desktop.autoAdjustScroll();
    }
    // The insert hint of a directional placement (consume or expel left and right, move up and down) while its gesture is
    // under way: the slot the window would go to, worked out with the same insert target
    gestureHintPreview(kind) {
        const active = Workspace.activeWindow;
        const window = active === null ? null : this.findTiledWindow(active);
        if (kind === "clear" || active === null || window === null) {
            setInsertHint(null);
            return;
        }
        const column = window.column;
        const grid = column.grid;
        const desktop = grid.desktop;
        const columns = grid.getColumns();
        const area = desktop.tilingArea;
        const offsetX = area.x - desktop.getScrollX();
        const gap = grid.config.gapsInnerHorizontal;
        const gapV = grid.config.gapsInnerVertical;
        let cursor = null;
        if (kind === "consume-left" || kind === "consume-right") {
            const left = kind === "consume-left";
            if (column.getWindowCount() === 1) {
                const neighbour = left ? grid.getLeftColumn(column) : grid.getRightColumn(column);
                if (neighbour !== null) {
                    cursor = { x: neighbour.getLeft() + offsetX + neighbour.getWidth() / 2, y: area.y + area.height - 4 };
                }
            }
            else {
                cursor = { x: left ? column.getLeft() + offsetX - gap / 2 : column.getRight() + offsetX + gap / 2, y: area.y + area.height / 2 };
            }
        }
        else {
            const windows = column.getWindows();
            const index = windows.indexOf(window);
            const up = kind === "move-up";
            const other = windows[index + (up ? -1 : 1)];
            if (other !== undefined) {
                const frame = other.client.kwinClient.frameGeometry;
                cursor = { x: column.getLeft() + offsetX + column.getWidth() / 2, y: up ? frame.y - gapV / 2 : frame.y + frame.height + gapV / 2 };
            }
        }
        const target = cursor === null ? null : this.insertTarget(desktop, columns, cursor);
        setInsertHint(target === null ? null : target.rect, String(active.internalId));
    }
    tileClient(client, grid, placement) {
        if (client.stateManager.getState() instanceof ClientState.Tiled) {
            return;
        }
        client.stateManager.setState(() => new ClientState.Tiled(this.world, client, grid, placement), 0 /* FocusPassing.Type.None */);
    }
    floatClient(client, recoverTiling = false, tileAfterFullScreen = false) {
        if (client.stateManager.getState() instanceof ClientState.Floating) {
            return;
        }
        client.unpark();
        client.stateManager.setState(() => new ClientState.Floating(this.world, client, this.config, !recoverTiling, tileAfterFullScreen, recoverTiling), 0 /* FocusPassing.Type.None */);
    }
    tileKwinClient(kwinClient, grid) {
        const client = this.clientMap.get(kwinClient);
        if (client === undefined) {
            return;
        }
        this.tileClient(client, grid);
    }
    floatKwinClient(kwinClient) {
        const client = this.clientMap.get(kwinClient);
        if (client === undefined) {
            return;
        }
        this.floatClient(client);
    }
    pinClient(kwinClient) {
        const client = this.clientMap.get(kwinClient);
        if (client === undefined) {
            return;
        }
        if (client.getMaximizedMode() !== 0 /* MaximizedMode.Unmaximized */) {
            // the client is not really kwin-tiled, just maximized
            kwinClient.tile = null;
            return;
        }
        client.stateManager.setState(() => new ClientState.Pinned(this.world, this.pinManager, this.desktopManager, kwinClient, this.config), 0 /* FocusPassing.Type.None */);
        this.pinManager.addClient(kwinClient);
        for (const desktop of this.desktopManager.getDesktopsForClient(kwinClient)) {
            desktop.onPinsChanged();
        }
    }
    unpinClient(kwinClient) {
        const client = this.clientMap.get(kwinClient);
        if (client === undefined) {
            return;
        }
        console.assert(client.stateManager.getState() instanceof ClientState.Pinned);
        client.stateManager.setState(() => new ClientState.Floating(this.world, client, this.config, false), 0 /* FocusPassing.Type.None */);
        this.pinManager.removeClient(kwinClient);
        for (const desktop of this.desktopManager.getDesktopsForClient(kwinClient)) {
            desktop.onPinsChanged();
        }
    }
    tileClientIfPossible(kwinClient) {
        const client = this.clientMap.get(kwinClient);
        if (client === undefined || !(client.stateManager.getState() instanceof ClientState.Floating)) {
            return;
        }
        if (!Clients.canTileEver(kwinClient) || !this.windowRuleEnforcer.shouldTile(kwinClient)) {
            return;
        }
        Clients.makeTileable(kwinClient);
        const desktop = this.desktopManager.getDesktopForClient(kwinClient);
        if (desktop === undefined) {
            return;
        }
        client.stateManager.setState(() => new ClientState.Tiled(this.world, client, desktop.grid), 0 /* FocusPassing.Type.None */);
    }
    setRememberedColumns(columns) {
        const copy = Object.create(null);
        for (const [key, saved] of Object.entries(columns)) {
            copy[key] = Object.assign({}, saved);
        }
        this.rememberedColumns = copy;
    }
    captureRememberedColumns() {
        const columns = Object.create(null);
        for (const [key, saved] of Object.entries(this.rememberedColumns)) {
            columns[key] = Object.assign({}, saved);
        }
        return columns;
    }
    static rememberedColumnKey(kwinClient) {
        const key = kwinClient.resourceClass !== "" ? kwinClient.resourceClass : kwinClient.resourceName;
        return key === "" ? null : key;
    }
    rememberColumnWidth(kwinClient) {
        if (!this.config.rememberColumnWidth) {
            return;
        }
        const key = ClientManager.rememberedColumnKey(kwinClient);
        if (key === null) {
            return;
        }
        const client = this.clientMap.get(kwinClient);
        if (client === undefined) {
            return;
        }
        const state = client.stateManager.getState();
        const saved = state instanceof ClientState.Tiled ?
            state.window.column.captureWidth() :
            state instanceof ClientState.TiledMinimized ? state.savedWidth : null;
        if (saved === null) {
            return;
        }
        this.rememberedColumns[key] = saved;
    }
    prepareRestore(floating, manual, frames) {
        this.restoredFloating = new Set(floating);
        this.restoredManual = new Set(manual);
        this.restoredFrames = new Map(frames.map(f => [f.id, { x: f.x, y: f.y, width: f.width, height: f.height }]));
    }
    captureFloating() {
        const floating = [];
        const manual = [];
        const floatingFrames = [];
        this.toggledManually.forEach(kwinClient => {
            const id = String(kwinClient.internalId);
            manual.push(id);
            if (this.isFloating(kwinClient)) {
                floating.push(id);
            }
        });
        this.floatingFrames.forEach((frame, kwinClient) => {
            floatingFrames.push({ id: String(kwinClient.internalId), x: frame.x, y: frame.y, width: frame.width, height: frame.height });
        });
        return { floating, manual, floatingFrames };
    }
    // a fixed-size window that only got tiled because it was full-screen floats again when it leaves full-screen mode;
    // one the user tiled, or a window rule tiles, stays
    tiledOnlyWhileFullScreen(kwinClient) {
        return Clients.isFixedSize(kwinClient) && !this.toggledManually.has(kwinClient) && !this.windowRuleEnforcer.shouldTile(kwinClient);
    }
    wasToggledManually(kwinClient) {
        return this.toggledManually.has(kwinClient);
    }
    toggleFloatingClient(kwinClient) {
        const client = this.clientMap.get(kwinClient);
        if (client === undefined || Clients.isPlasmaUi(kwinClient)) {
            return;
        }
        this.toggledManually.add(kwinClient);
        const clientState = client.stateManager.getState();
        if ((clientState instanceof ClientState.Floating || clientState instanceof ClientState.Pinned) && Clients.canTileEver(kwinClient)) {
            Clients.makeTileable(kwinClient);
            const desktop = this.desktopManager.getDesktopForClient(kwinClient);
            if (desktop === undefined) {
                return;
            }
            const frame = kwinClient.frameGeometry;
            this.floatingFrames.set(kwinClient, { x: frame.x.round(), y: frame.y.round(), width: frame.width.round(), height: frame.height.round() });
            if (clientState instanceof ClientState.Floating && frame.width.round() > 0) {
                // niri's floating remove_tile: the column is as wide as the floating window is now
                client.preferredWidth = frame.width.round();
            }
            client.stateManager.setState(() => new ClientState.Tiled(this.world, client, desktop.grid), 0 /* FocusPassing.Type.None */);
        }
        else if (clientState instanceof ClientState.Tiled) {
            const saved = this.floatingFrames.get(kwinClient);
            client.stateManager.setState(() => new ClientState.Floating(this.world, client, this.config, saved === undefined), 0 /* FocusPassing.Type.None */);
            if (saved !== undefined) {
                const area = Workspace.clientArea(0 /* ClientAreaOption.PlacementArea */, kwinClient.output, Clients.getKwinDesktopApprox(kwinClient));
                const { x, y } = ClientManager.clampFloatingPosition(area, saved.x, saved.y, saved.width, saved.height);
                client.place(x, y, saved.width, saved.height);
            }
        }
    }
    hasClient(kwinClient) {
        return this.clientMap.has(kwinClient);
    }
    // where a tiled window ends up (niri warps to it), null while Kiri has not placed it yet
    getWarpFrame(kwinClient) {
        const window = this.findTiledWindow(kwinClient);
        return window === null ? undefined : window.client.getPlacement();
    }
    // `kwinClient` is a dialog or other transient of `parent`, directly or through other transients
    static isTransientOf(kwinClient, parent) {
        let current = kwinClient.transientFor;
        for (let depth = 0; current !== null && depth < 32; depth++) {
            if (current === parent) {
                return true;
            }
            current = current.transientFor;
        }
        return false;
    }
    onClientFocused(kwinClient) {
        // a new window that KWin activated before the script heard of it is placed by addClient, which needs the
        // forced output (the click on the empty output) still there; it clears it
        if (!Clients.isShellUi(kwinClient) && this.clientMap.has(kwinClient)) {
            this.desktopManager.setForcedOutput(null);
            const tiled = this.findTiledWindow(kwinClient);
            if (tiled !== null) {
                this.desktopManager.rememberFocusedOutput(tiled.column.grid.desktop.outputName);
            }
            else if (this.isFloating(kwinClient) && kwinClient.output) {
                this.desktopManager.rememberFocusedOutput(kwinClient.output.name);
            }
        }
        if (Clients.isShellUi(kwinClient)) {
            // KRunner, panels and their popups are no focus change for the layout: no scroll, no warp
            this.lastShellFocused = this.clientMap.has(kwinClient) ? kwinClient : null;
            return;
        }
        if (this.shellReturnUntil > 0) {
            const armed = Date.now() <= this.shellReturnUntil;
            this.shellReturnUntil = 0;
            if (armed && !KiriFocus.peek(kwinClient) && !this.isNewClient(kwinClient)) {
                const before = Workspace.activeWindow;
                this.activateShellReturn(kwinClient);
                if (Workspace.activeWindow !== before) {
                    return;
                }
            }
        }
        // a floating window that gets the focus right after a warp to a tiled window under it gives it back
        const warped = this.warpedToTiled;
        this.warpedToTiled = null;
        const now = Date.now();
        if (warped !== null && warped.client !== kwinClient && now - warped.time < 800 &&
            // not after a switch to another desktop or a minimize, where KWin's pick is the user's
            isOnShownDesktop(warped.client) && !warped.client.minimized &&
            this.isFloating(kwinClient) && !KiriFocus.peek(kwinClient) && this.clientMap.has(warped.client) &&
            // a dialog of the window (X11 modal ones take every activation of their parent) is KWin's choice, and one
            // return per second at most: KWin may hand the focus back at once, and that must never become a loop
            !ClientManager.isTransientOf(kwinClient, warped.client) && now - this.lastWarpReturn >= ClientManager.warpReturnGapMs) {
            this.lastWarpReturn = now;
            KiriFocus.mark(warped.client);
            activateWindow(warped.client, "client-manager");
            return;
        }
        if (kwinClient !== this.lastFocusedClient) {
            this.focusedBefore = this.lastFocusedClient;
        }
        this.lastActivationTime = Date.now();
        this.lastActivationByKiri = KiriFocus.peek(kwinClient);
        this.lastFocusedClient = kwinClient;
        this.lastPickStamp = this.focusStamps.get(kwinClient) ?? 0;
        this.focusStamps.set(kwinClient, ++this.focusCounter);
        // like niri, only focus changes made by Kiri move the cursor
        const focusedByKiri = KiriFocus.take(kwinClient);
        const warp = this.config.cursorFollowsFocus && focusedByKiri;
        if (this.isFloating(kwinClient)) {
            this.floatingFocusOrder = this.floatingFocusOrder.filter(c => c !== kwinClient);
            this.floatingFocusOrder.push(kwinClient);
        }
        const window = this.findTiledWindow(kwinClient);
        if (window !== null) {
            const holdView = KiriFocus.takeHoldView(kwinClient);
            const held = this.closedSlot !== null || holdView ? window.column.grid.desktop.getScrollX() : null;
            window.onFocused();
            if (held !== null) {
                window.column.grid.desktop.setScroll(held, true);
            }
        }
        if (warp && (window !== null || this.isFloating(kwinClient))) {
            if (window !== null) {
                this.warpedToTiled = { client: kwinClient, time: Date.now() };
            }
            requestCursorWarp();
        }
    }
    // niri's focus-window-previous (`scope`, `appOnly` filters)
    findPreviousFocused(scope = "all", appOnly = false) {
        const active = Workspace.activeWindow;
        const activeApp = appOnly && active !== null ? active.resourceClass : null;
        let best = null;
        let bestStamp = -1;
        const focused = this.desktopManager.getFocusedOutput();
        for (const [kwinClient, stamp] of this.focusStamps) {
            if (kwinClient === active || kwinClient.minimized || stamp <= bestStamp || !this.clientMap.has(kwinClient)) {
                continue;
            }
            // a parked tiled window may be reported on a neighbouring output: its strip says where it is
            if (scope !== "all" && (this.findTiledWindow(kwinClient)?.column.grid.desktop.outputName ?? kwinClient.output?.name) !== focused.name) {
                continue;
            }
            if (scope === "workspace" && kwinClient.desktops.length > 0 && !kwinClient.desktops.includes(currentDesktopOn(focused))) {
                continue;
            }
            if (activeApp !== null && kwinClient.resourceClass !== activeApp) {
                continue;
            }
            best = kwinClient;
            bestStamp = stamp;
        }
        return best;
    }
    // add the window to the marks, or take it off when it is there already
    toggleMark(kwinClient) {
        if (!this.clientMap.has(kwinClient)) {
            return;
        }
        if (this.marks.includes(kwinClient)) {
            this.marks = this.marks.filter(marked => marked !== kwinClient);
        }
        else {
            this.marks.push(kwinClient);
        }
    }
    isMarked(kwinClient) {
        return this.marks.includes(kwinClient);
    }
    // the mark after (or before) the active window, wrapping around; from an unmarked window the first (last) one
    findMark(forward) {
        const marks = this.marks.filter(marked => this.clientMap.has(marked));
        if (marks.length === 0) {
            return null;
        }
        const at = Workspace.activeWindow === null ? -1 : marks.indexOf(Workspace.activeWindow);
        if (at === -1) {
            return forward ? marks[0] : marks[marks.length - 1];
        }
        return marks[(at + (forward ? 1 : marks.length - 1)) % marks.length];
    }
    isDesktopOccupied(kwinDesktop) {
        for (const kwinClient of this.clientMap.keys()) {
            if (kwinClient.normalWindow && kwinClient.desktops.includes(kwinDesktop)) {
                return true;
            }
        }
        return false;
    }
    isFloating(kwinClient) {
        const client = this.clientMap.get(kwinClient);
        return client !== undefined && client.stateManager.getState() instanceof ClientState.Floating;
    }
    // a floating window the user's keys may move, resize and focus; not the desktop, panels or popups
    isUserFloating(kwinClient) {
        return this.isFloating(kwinClient) && !Clients.placesItself(kwinClient);
    }
    // the floating window that was focused last on the current desktop and screen (niri's active window)
    findLastFocusedFloating() {
        const candidates = [
            ...this.floatingFocusOrder.slice().reverse(),
            ...Array.from(this.clientMap.keys()).filter(c => !this.floatingFocusOrder.includes(c)).reverse(),
        ];
        for (const kwinClient of candidates) {
            if (this.isFloatingOnCurrentDesktop(kwinClient)) {
                return kwinClient;
            }
        }
        return null;
    }
    isFloatingOnCurrentDesktop(kwinClient) {
        return this.isUserFloating(kwinClient) &&
            !kwinClient.minimized &&
            kwinClient.desktops.includes(currentDesktopOn(kwinClient.output)) &&
            (kwinClient.activities.length === 0 || kwinClient.activities.includes(Workspace.currentActivity)) &&
            kwinClient.output === this.desktopManager.getFocusedOutput();
    }
    // niri's focus-left/right/up/down in the floating layer: the nearest window in that direction
    focusFloatingDirectional(active, dx, dy) {
        let others = 0;
        const center = (c) => {
            const frame = c.frameGeometry;
            return { x: frame.x + frame.width / 2, y: frame.y + frame.height / 2 };
        };
        const from = center(active);
        let best = null;
        let bestDistance = Infinity;
        for (const kwinClient of this.clientMap.keys()) {
            if (kwinClient === active || !this.isFloatingOnCurrentDesktop(kwinClient)) {
                continue;
            }
            others++;
            const to = center(kwinClient);
            const distance = dx * (to.x - from.x) + dy * (to.y - from.y);
            if (distance > 0 && distance < bestDistance) {
                best = kwinClient;
                bestDistance = distance;
            }
        }
        if (best !== null) {
            KiriFocus.mark(best);
            activateWindow(best, "client-manager");
        }
        return best !== null;
    }
    getTopFloatingOnOutput(output) {
        for (const kwinClient of this.floatingFocusOrder.slice().reverse()) {
            if (this.isFloatingOnCurrentDesktop(kwinClient) && kwinClient.output.name === output.name && !kwinClient.minimized) {
                return kwinClient;
            }
        }
        return null;
    }
    moveFloatingToOutput(kwinClient, target) {
        const client = this.clientMap.get(kwinClient);
        if (client === undefined || !this.isFloating(kwinClient)) {
            return;
        }
        const kwinDesktop = Clients.getKwinDesktopApprox(kwinClient);
        // it follows the target output to the desktop that output shows
        const targetDesktop = kwinClient.desktops.length === 1 ? currentDesktopOn(target) : kwinDesktop;
        const from = Workspace.clientArea(0 /* ClientAreaOption.PlacementArea */, kwinClient.output, kwinDesktop);
        const to = Workspace.clientArea(0 /* ClientAreaOption.PlacementArea */, target, targetDesktop);
        const frame = kwinClient.frameGeometry;
        const width = Math.min(frame.width.round(), Math.round(to.width));
        const height = Math.min(frame.height.round(), Math.round(to.height));
        const x = to.x + (frame.x - from.x) / Math.max(1, from.width) * to.width;
        const y = to.y + (frame.y - from.y) / Math.max(1, from.height) * to.height;
        const pos = ClientManager.clampFloatingPosition(to, Math.round(x), Math.round(y), width, height);
        if (kwinClient.desktops.length === 1 && kwinClient.desktops[0] !== targetDesktop) {
            kwinClient.desktops = [targetDesktop];
        }
        client.place(pos.x, pos.y, width, height);
        activateWindow(kwinClient, "move-to-monitor");
    }
    focusFloatingExtreme(active, edge) {
        let best = null;
        let bestValue = Infinity;
        for (const kwinClient of this.clientMap.keys()) {
            if (!this.isFloatingOnCurrentDesktop(kwinClient)) {
                continue;
            }
            const frame = kwinClient.frameGeometry;
            const value = edge === "left" ? frame.x : edge === "right" ? -frame.x : edge === "top" ? frame.y : -frame.y;
            if (value < bestValue) {
                best = kwinClient;
                bestValue = value;
            }
        }
        if (best !== null && best !== active) {
            KiriFocus.mark(best);
            activateWindow(best, "client-manager");
        }
    }
    // niri's recompute_logical_pos: at least a quarter of the window (10 to 75 px) stays in the work area
    static clampFloatingPosition(area, x, y, width, height) {
        const minOnScreenX = Math.min(Math.max(width / 4, 10), 75);
        const minOnScreenY = Math.min(Math.max(height / 4, 10), 75);
        return {
            x: Math.min(Math.max(x, area.x - (width - minOnScreenX)), rectRight(area) - minOnScreenX),
            y: Math.min(Math.max(y, area.y - (height - minOnScreenY)), rectBottom(area) - minOnScreenY),
        };
    }
    moveFloatingClient(kwinClient, dx, dy) {
        const client = this.clientMap.get(kwinClient);
        if (client === undefined || !this.isUserFloating(kwinClient)) {
            return false;
        }
        const area = Workspace.clientArea(0 /* ClientAreaOption.PlacementArea */, kwinClient.output, Clients.getKwinDesktopApprox(kwinClient));
        const frame = kwinClient.frameGeometry;
        const width = frame.width.round();
        const height = frame.height.round();
        const pos = ClientManager.clampFloatingPosition(area, frame.x.round() + dx, frame.y.round() + dy, width, height);
        client.place(pos.x, pos.y, width, height);
        return true;
    }
    // niri resizes a floating window relative to the work area; the top-left corner stays
    resizeFloatingClient(kwinClient, horizontal, size) {
        const client = this.clientMap.get(kwinClient);
        if (client === undefined) {
            return;
        }
        const area = Workspace.clientArea(0 /* ClientAreaOption.PlacementArea */, kwinClient.output, Clients.getKwinDesktopApprox(kwinClient));
        const frame = kwinClient.frameGeometry;
        // the window rules' limits count too, like at open
        const min = horizontal ? client.getMinWidth() : client.getMinHeight();
        const max = horizontal ? client.getMaxWidth() : client.getMaxHeight();
        size = Math.max(1, Math.round(size));
        if (max > 0) {
            size = Math.min(size, max);
        }
        size = Math.max(size, min);
        const width = horizontal ? size : frame.width.round();
        const height = horizontal ? frame.height.round() : size;
        const { x, y } = ClientManager.clampFloatingPosition(area, frame.x.round(), frame.y.round(), width, height);
        client.place(x, y, width, height);
    }
    floatingAreaSize(kwinClient, horizontal) {
        const area = Workspace.clientArea(0 /* ClientAreaOption.PlacementArea */, kwinClient.output, Clients.getKwinDesktopApprox(kwinClient));
        return horizontal ? area.width : area.height;
    }
    adjustFloatingSize(kwinClient, horizontal, percent) {
        const available = this.floatingAreaSize(kwinClient, horizontal);
        const frame = kwinClient.frameGeometry;
        const current = horizontal ? frame.width : frame.height;
        (horizontal ? this.floatingPresetIndex.width : this.floatingPresetIndex.height).delete(kwinClient);
        this.resizeFloatingClient(kwinClient, horizontal, current + available * percent / 100);
    }
    setFloatingSize(kwinClient, horizontal, change) {
        const frame = kwinClient.frameGeometry;
        const current = horizontal ? frame.width : frame.height;
        (horizontal ? this.floatingPresetIndex.width : this.floatingPresetIndex.height).delete(kwinClient);
        this.resizeFloatingClient(kwinClient, horizontal, change.resolve(current, this.floatingAreaSize(kwinClient, horizontal), 0));
    }
    // niri's toggle_window_width: next preset, else the first preset larger than the window (`presets` are in pixels)
    cycleFloatingSizePreset(kwinClient, horizontal, forwards, presets) {
        const len = presets.length;
        if (len === 0) {
            return;
        }
        const indices = horizontal ? this.floatingPresetIndex.width : this.floatingPresetIndex.height;
        const frame = kwinClient.frameGeometry;
        const current = horizontal ? frame.width : frame.height;
        let index = indices.get(kwinClient);
        if (index !== undefined && index < len) {
            index = (index + (forwards ? 1 : len - 1)) % len;
        }
        else if (forwards) {
            index = presets.findIndex(preset => current + 1 < preset);
            if (index < 0) {
                index = 0;
            }
        }
        else {
            index = len - 1;
            for (let i = len - 1; i >= 0; i--) {
                if (presets[i] + 1 < current) {
                    index = i;
                    break;
                }
            }
        }
        this.resizeFloatingClient(kwinClient, horizontal, presets[index]);
        indices.set(kwinClient, index);
    }
    findClientById(id) {
        for (const kwinClient of this.clientMap.keys()) {
            if (String(kwinClient.internalId) === id) {
                return kwinClient;
            }
        }
        return undefined;
    }
    getFloatingOnDesktop(kwinDesktop, output) {
        const result = [];
        for (const kwinClient of this.clientMap.keys()) {
            if (!this.isFloating(kwinClient) || kwinClient.minimized || !(kwinClient.normalWindow || kwinClient.dialog)) {
                continue;
            }
            if (output !== undefined && kwinClient.output.name !== output.name) {
                continue;
            }
            const there = kwinClient.desktops.length === 0 ? kwinDesktop === currentDesktopOn(kwinClient.output) : kwinClient.desktops.includes(kwinDesktop);
            if (there) {
                result.push(kwinClient);
            }
        }
        return result;
    }
    // a window picked up in the overview leaves its column, so the others fill the column as in niri's interactive move;
    // a window alone in its column stays (nothing else to resize)
    overviewDragStart(kwinClient) {
        this.overviewDragEnd();
        const client = this.clientMap.get(kwinClient);
        // a dialog of a tiled window is not draggable itself (findTiledWindow would hand back its parent)
        const window = client !== undefined && kwinClient.transientFor === null ? this.findTiledWindow(kwinClient) : null;
        if (client === undefined || window === null || window.column.getWindowCount() < 2) {
            return false;
        }
        const column = window.column;
        this.overviewDragSlot = {
            client: client,
            grid: column.grid,
            placement: {
                column: column,
                after: column.getAboveWindow(window),
                leftColumn: column.grid.getLeftColumn(column),
            },
        };
        // niri never shows a title bar on the held tile: the window keeps its tiled look while it is held
        client.keepTitlebarHidden = true;
        try {
            client.stateManager.setState(() => new ClientState.Floating(this.world, client, this.config, false), 0 /* FocusPassing.Type.None */);
        }
        finally {
            client.keepTitlebarHidden = false;
        }
        return true;
    }
    // the overview drag ended (cancelled or dropped): the window goes back to its place in the column
    overviewDragEnd() {
        const slot = this.overviewDragSlot;
        if (slot === null) {
            return;
        }
        this.overviewDragSlot = null;
        if (!(slot.client.stateManager.getState() instanceof ClientState.Floating)) {
            return;
        }
        // the window may have changed desktops while it was held, or its desktop may be gone
        const kwinClient = slot.client.kwinClient;
        const desktop = this.desktopManager.getDesktopForClient(kwinClient, slot.grid.desktop.outputName);
        if (desktop === undefined) {
            // on several desktops or activities now: like any tiled window, it is tiled again once that settles
            slot.client.stateManager.setState(() => new ClientState.Floating(this.world, slot.client, this.config, false, false, true), 0 /* FocusPassing.Type.None */);
            return;
        }
        if (desktop.grid === slot.grid) {
            this.tileClient(slot.client, slot.grid, slot.placement);
        }
        else {
            this.tileClient(slot.client, desktop.grid);
        }
    }
    // a tiled window dropped in the overview: `columnIndex` and `tile` count the target's columns without the dragged window
    overviewDrop(kwinClient, kwinDesktop, columnIndex, tile, outputName) {
        const window = kwinClient.transientFor === null ? this.findTiledWindow(kwinClient) : null;
        const desktop = this.desktopManager.getDesktopInCurrentActivity(kwinDesktop, outputName);
        if (window === null || desktop === undefined) {
            return;
        }
        const grid = desktop.grid;
        const oldColumn = window.column;
        if (oldColumn.grid.desktop.outputName !== desktop.outputName) {
            oldColumn.homeOutput = undefined; // put there by the user now: a returning output does not pull it back
        }
        const others = grid.getColumns().filter(column => !(column === oldColumn && column.getWindowCount() === 1));
        const wasFocused = window.isFocused();
        const pass = wasFocused ? 1 /* FocusPassing.Type.Immediate */ : 0 /* FocusPassing.Type.None */;
        if (tile >= 0 && others.length > 0) {
            const column = others[Math.max(0, Math.min(columnIndex, others.length - 1))];
            const windows = column.getWindows().filter(w => w !== window);
            const index = Math.max(0, Math.min(tile, windows.length));
            if (column === oldColumn) {
                const current = column.getWindows().indexOf(window);
                for (let i = current; i > index; i--) {
                    column.moveWindowUp(window);
                }
                for (let i = current; i < index; i++) {
                    column.moveWindowDown(window);
                }
            }
            else {
                window.moveToColumn(column, true, pass, index === 0 ? null : windows[index - 1]);
            }
        }
        else {
            const left = columnIndex <= 0 || others.length === 0 ? null : others[Math.min(columnIndex, others.length) - 1];
            if (oldColumn.getWindowCount() === 1) {
                // the column itself moves; an empty new column would take the focus when the old one is removed
                oldColumn.moveToGrid(grid, left);
            }
            else {
                window.moveToColumn(new Column(grid, left), true, 0 /* FocusPassing.Type.None */);
            }
        }
        if (kwinClient.desktops.length !== 1 || kwinClient.desktops[0] !== kwinDesktop) {
            kwinClient.desktops = [kwinDesktop];
        }
        window.focus();
    }
    // niri's InsertPosition::Floating: it stays floating on the desktop under the pointer and takes the focus
    overviewDropFloating(kwinClient, kwinDesktop, x, y, output) {
        const client = this.clientMap.get(kwinClient);
        if (client === undefined || !this.isFloating(kwinClient) || !Number.isFinite(x) || !Number.isFinite(y)) {
            return;
        }
        const area = Workspace.clientArea(0 /* ClientAreaOption.PlacementArea */, output ?? kwinClient.output, kwinDesktop);
        const g = kwinClient.frameGeometry;
        const nx = Math.max(area.x, Math.min(x, area.x + area.width - g.width));
        const ny = Math.max(area.y, Math.min(y, area.y + area.height - g.height));
        if (kwinClient.desktops.length !== 1 || kwinClient.desktops[0] !== kwinDesktop) {
            // dropped as floating: one that only floated because it was on all desktops is not tiled again
            client.stateManager.setState(() => new ClientState.Floating(this.world, client, this.config, false), 0 /* FocusPassing.Type.None */);
            kwinClient.desktops = [kwinDesktop];
        }
        client.place(Math.round(nx), Math.round(ny), g.width, g.height);
        activateWindow(kwinClient, "client-manager");
    }
    findTiledWindow(kwinClient) {
        const client = this.clientMap.get(kwinClient);
        if (client === undefined) {
            return null;
        }
        return this.findTiledWindowOfClient(client);
    }
    findTiledWindowOfClient(client) {
        const clientState = client.stateManager.getState();
        if (clientState instanceof ClientState.Tiled) {
            return clientState.window;
        }
        else if (client.transientFor !== null) {
            return this.findTiledWindowOfClient(client.transientFor);
        }
        else {
            return null;
        }
    }
    removeAllClients(forReload) {
        for (const kwinClient of Array.from(this.clientMap.keys())) {
            const client = this.clientMap.get(kwinClient);
            if (client !== undefined) {
                client.scriptStopping = true;
                client.reloading = forReload;
            }
            this.removeClient(kwinClient, 0 /* FocusPassing.Type.None */);
        }
    }
    reapplyOpacities() {
        for (const client of this.clientMap.values()) {
            client.reapplyOpacity();
        }
    }
    destroy(forReload = false) {
        this.remapTimer.destroy();
        this.startupTimer?.destroy();
        this.removeAllClients(forReload);
    }
}
ClientManager.kwinPickMs = 150;
// niri's interactive move: the window leaves the grid after 256 px of pointer travel and is tiled again on release
ClientManager.dragStartDistance = 256;
ClientManager.dragOpacity = 0.75;
// niri's insert_position: the closest gap between columns or between the windows of the column under the pointer
// `previous` is the target shown a moment ago: it keeps the win until another gap is closer by `insertHysteresis`, so
// a pointer resting where two gaps are almost equally far (the middle of a column) does not flip the hint with every
// pixel it moves or every size a client settles on (a terminal that snaps to its character cells)
ClientManager.insertHysteresis = 24;
// ---- the window-drag touchpad gesture (kiri_swipe sends the finger travel in pixels, the effect paints the window under the
// fingers). A tiled window keeps its place in the grid while it is carried: a virtual pointer, starting at the window's
// centre and moving with the fingers, picks the same drop target as the mouse drag does (insertTarget: a gap between
// columns, or above or below a window of a column), the same insert hint shows it and the same edge scroll applies.
// Letting go drops the window there; a cancel, or a drop near where it started, leaves it in its place.
ClientManager.GESTURE_DROP_LEAD = 0.34;
ClientManager.GESTURE_EDGE_MARGIN = 40; // the window's centre this far beyond the top or bottom edge...
ClientManager.GESTURE_EDGE_DWELL = 300; // ...for this long sends it to the neighbouring desktop
ClientManager.GESTURE_DROP_MIN = 60; // a drop closer than this to where the drag began puts the window back
ClientManager.warpReturnGapMs = 1000;
class ClientWrapper {
    constructor(kwinClient, constructInitialState, transientFor, rulesSignalManager) {
        this.kwinClient = kwinClient;
        this.transientFor = transientFor;
        this.rulesSignalManager = rulesSignalManager;
        this._ownNoBorder = null;
        this.keepTitlebarHidden = false;
        this.createdAt = Date.now();
        this.x11 = false;
        this.windowedFullScreen = false;
        // a window that opened full-screen with a default (or rule) column width: niri gives its column that width, so the
        // size KWin restores when it leaves full-screen is not taken as the column's, until the window has settled
        this.holdDefaultWidth = false;
        this.holdUntil = 0;
        this.maximizedSeen = false;
        this.hadSlot = false;
        // asked to leave full-screen mode; KWin reports it only once the client answers, until then Kiri lays the window out
        // as it will be
        this.leavingFullScreen = false;
        // the world is rebuilt at once (a settings reload): the windows stay exactly where and as large as they are, because
        // KWin answers a frame set now after the new world has already set its own
        this.reloading = false;
        this.scriptStopping = false; // the script is stopping: full-screen and maximized windows stay so
        this.lastPlacementTime = 0;
        this.parked = false;
        this.userResizeIgnored = false;
        this.awaitingCommit = false;
        this.answeredSizeRequest = false;
        this.askedSize = null;
        this.sizeBeforeAsk = null;
        this.lastAnswer = null;
        this.refusal = null;
        // a refusal that is far off (a fixed aspect ratio, scrcpy, wine) becomes a bound of the window's height; see
        // takeLearnedHeight
        this.learnedMinHeight = 0;
        this.learnedMaxHeight = Infinity;
        this.learnedHeightPending = false;
        // niri's min-width, min-height, max-width and max-height window rules; a rule can only tighten the limits
        this.ruleLimits = { minWidth: 0, minHeight: 0, maxWidth: 0, maxHeight: 0 };
        this.rulesKey = "";
        this.ruleOpacity = null;
        this.ignoreRuleOpacity = false;
        this.baseOpacity = 1;
        this.opacityApplied = false;
        // maximized-to-edges requested while the window is full-screen: niri keeps it and shows it when the window leaves
        // full-screen (KWin itself ignores the request)
        this.maximizeAfterFullScreen = null;
        this.kwinClient = kwinClient;
        this.transientFor = transientFor;
        this.transients = [];
        this.fullScreenSeen = kwinClient.fullScreen;
        this.signalManager = ClientWrapper.initSignalManager(this);
        this.rulesSignalManager = rulesSignalManager;
        this.preferredWidth = kwinClient.frameGeometry.width.round();
        this.manipulatingGeometry = new Doer();
        this.partialCommitDelayer = new Delayer(ClientWrapper.partialCommitWaitMs, () => this.onPartialCommitWaitOver());
        this.lastPlacement = null;
        this.stateManager = new ClientState.Manager(constructInitialState(this));
        // only now: the parent walks its dialogs while it is arranged, and this one has no state before this line
        if (transientFor !== null) {
            transientFor.addTransient(this);
        }
    }
    getMinWidth() {
        return Math.max(this.kwinClient.minSize.width.ceil(), this.ruleLimits.minWidth);
    }
    getMinHeight() {
        return Math.max(this.kwinClient.minSize.height.ceil(), this.ruleLimits.minHeight, this.learnedMinHeight);
    }
    getMaxWidth() {
        return ClientWrapper.limit(this.kwinClient.maxSize.width.floor(), this.ruleLimits.maxWidth);
    }
    getMaxHeight() {
        const max = ClientWrapper.limit(this.kwinClient.maxSize.height.floor(), this.ruleLimits.maxHeight);
        return this.learnedMaxHeight === Infinity ? max : max > 0 ? Math.min(max, this.learnedMaxHeight) : this.learnedMaxHeight;
    }
    learnHeight(answer) {
        if (this.kwinClient.fullScreen || this.windowedFullScreen ||
            (this.getMaximizedMode() ?? 0 /* MaximizedMode.Unmaximized */) !== 0 /* MaximizedMode.Unmaximized */ ||
            Math.abs(answer.height - answer.askedHeight) <= ClientWrapper.snapToleranceHeight) {
            return;
        }
        if (answer.height < answer.askedHeight) {
            this.learnedMaxHeight = Math.round(answer.height);
        }
        else {
            this.learnedMinHeight = Math.round(answer.height);
        }
        this.learnedHeightPending = true;
    }
    takeLearnedHeight() {
        const pending = this.learnedHeightPending;
        this.learnedHeightPending = false;
        return pending;
    }
    forgetLearnedHeight() {
        this.learnedMinHeight = 0;
        this.learnedMaxHeight = Infinity;
        this.learnedHeightPending = false;
        this.refusal = null;
        this.lastAnswer = null;
    }
    static limit(clientMax, ruleMax) {
        if (ruleMax <= 0) {
            return clientMax;
        }
        return clientMax <= 0 ? ruleMax : Math.min(clientMax, ruleMax);
    }
    setRuleOpacity(opacity) {
        if (opacity === this.ruleOpacity) {
            return;
        }
        this.ruleOpacity = opacity;
        if (opacity === null || opacity >= 1) {
            this.ignoreRuleOpacity = false;
        }
        this.applyOpacity();
    }
    toggleRuleOpacity() {
        this.ignoreRuleOpacity = !this.ignoreRuleOpacity;
        this.applyOpacity();
    }
    hasRuleOpacity() {
        return this.ruleOpacity !== null && this.ruleOpacity < 1;
    }
    setBaseOpacity(opacity) {
        this.baseOpacity = opacity;
        this.applyOpacity();
    }
    // the decorations effect was loaded or unloaded; a window whose opacity Kiri never set keeps KWin's
    reapplyOpacity() {
        if (this.opacityApplied) {
            this.applyOpacity();
        }
    }
    applyOpacity() {
        this.opacityApplied = true;
        const rule = this.ruleOpacity === null || this.ignoreRuleOpacity ? 1 : Math.min(Math.max(this.ruleOpacity, 0), 1);
        const opacity = this.baseOpacity * rule;
        // with the decorations effect the window is dimmed over its blur, KWin's opacity would fade the blur too
        const byEffect = opacityByEffect();
        setWindowOpacity(String(this.kwinClient.internalId), byEffect ? opacity : null);
        const kwinOpacity = byEffect ? 1 : opacity;
        if (this.kwinClient.opacity !== kwinOpacity) {
            this.kwinClient.opacity = kwinOpacity;
        }
    }
    getPlacement() {
        return this.lastPlacement;
    }
    // like niri's configure throttling during a resize: a client that has not committed its last size is not sent
    // another one
    place(x, y, width, height, throttle = false) {
        this.manipulatingGeometry.do(() => {
            if (this.kwinClient.resize && !this.userResizeIgnored) {
                // the window is being resized by the user: only tell the effect where to paint it
                const frame = this.kwinClient.frameGeometry;
                const moved = frame.x.round() !== x;
                setVisualPosition(String(this.kwinClient.internalId), moved ? [x, frame.y.round()] : null);
                return;
            }
            setVisualPosition(String(this.kwinClient.internalId), null);
            [x, y, width, height] = this.park(x, y, width, height);
            const current = this.kwinClient.frameGeometry;
            if (throttle && this.awaitingCommit && Date.now() - this.lastPlacementTime < ClientWrapper.maxConfigureWaitMs) {
                return;
            }
            // a client that does not take a size (a terminal that snaps to whole cells) is not asked again; it keeps its
            // place with its own size in the corner of its slot, like niri
            let frameWidth = width;
            let frameHeight = height;
            const refusal = this.refusal;
            if (refusal !== null && refusal.askedWidth === width && refusal.askedHeight === height &&
                Math.round(refusal.width) === Math.round(current.width) && Math.round(refusal.height) === Math.round(current.height)) {
                frameWidth = refusal.width; // the answer, not the read size, so fractions don't add up
                frameHeight = refusal.height;
            }
            this.lastPlacement = Qt.rect(x, y, width, height);
            if (current.width === width && current.height === height) {
                // the window already has the size: an earlier ask for another one is superseded, and what answers it
                // later (or a move at this size) is not a refusal
                this.askedSize = null;
                this.awaitingCommit = false;
                this.partialCommitDelayer.stop();
            }
            if (current.x === x && current.y === y && current.width === frameWidth && current.height === frameHeight) {
                // a repeated set makes some Xwayland clients redraw
                return;
            }
            this.lastPlacementTime = Date.now();
            this.awaitingCommit = current.width !== frameWidth || current.height !== frameHeight;
            if (this.awaitingCommit) {
                this.askedSize = { width: frameWidth, height: frameHeight };
                this.sizeBeforeAsk = { width: Math.round(current.width), height: Math.round(current.height) };
                this.partialCommitDelayer.run();
            }
            else {
                this.partialCommitDelayer.stop();
            }
            const frame = frameWidth === width && frameHeight === height ? this.lastPlacement : Qt.rect(x, y, frameWidth, frameHeight);
            this.kwinClient.frameGeometry = frame;
            if (this.kwinClient.frameGeometry !== frame) {
                // frameGeometry assignment failed. This sometimes happens on Wayland
                // when a window is off-screen, effectively making it stuck there.
                this.kwinClient.frameGeometry.x = x; // This makes it unstuck.
                this.kwinClient.frameGeometry = frame;
            }
        });
    }
    isPartialCommit(frame) {
        const before = this.sizeBeforeAsk;
        const asked = this.askedSize;
        const placed = this.lastPlacement;
        if (before === null || asked === null || placed === null) {
            return false;
        }
        const position = this.kwinClient.frameGeometry;
        return frame.width === before.width && frame.height === before.height &&
            (before.width !== asked.width || before.height !== asked.height) &&
            Math.round(position.x) === Math.round(placed.x) && Math.round(position.y) === Math.round(placed.y);
    }
    recordAnswer(frame) {
        const asked = this.askedSize;
        if (asked === null || (frame.width === asked.width && frame.height === asked.height)) {
            return;
        }
        const answer = { askedWidth: asked.width, askedHeight: asked.height, width: frame.width, height: frame.height };
        const last = this.lastAnswer;
        if (last !== null && last.askedWidth === answer.askedWidth && last.askedHeight === answer.askedHeight && last.width === answer.width && last.height === answer.height) {
            this.refusal = answer;
            this.learnHeight(answer);
        }
        this.lastAnswer = answer;
    }
    onPartialCommitWaitOver() {
        if (!this.awaitingCommit || this.askedSize === null || this.sizeBeforeAsk === null ||
            Date.now() - this.lastPlacementTime < ClientWrapper.partialCommitWaitMs) {
            return;
        }
        const frame = { width: this.kwinClient.frameGeometry.width.round(), height: this.kwinClient.frameGeometry.height.round() };
        if (frame.width === this.sizeBeforeAsk.width && frame.height === this.sizeBeforeAsk.height) {
            this.awaitingCommit = false;
            this.recordAnswer(frame);
        }
    }
    setFrame(rect) {
        this.manipulatingGeometry.do(() => {
            this.kwinClient.frameGeometry = rect;
        });
    }
    // a full-screen X11 window must not be moved while it is out of view: Wine (and other toolkits that watch their
    // ConfigureNotify) take a move off the monitor for the end of full-screen mode and drop it, so the game came back
    // maximized or floating. Its real place stays the whole screen, KWin keeps it below the other windows, and the effect
    // paints it where its column is
    park(x, y, width, height) {
        const kwinClient = this.kwinClient;
        const id = String(kwinClient.internalId);
        if (this.x11 && kwinClient.fullScreen && !this.windowedFullScreen && canParkWindows()) {
            const area = Workspace.clientArea(4 /* ClientAreaOption.FullScreenArea */, kwinClient.output, Clients.getKwinDesktopApprox(kwinClient));
            const originX = area.x.round();
            const originY = area.y.round();
            if (x !== originX || y !== originY) {
                this.parked = true;
                setParkedPosition(id, [x, y]);
                return [originX, originY, area.width.round(), area.height.round()];
            }
        }
        this.parked = false;
        setParkedPosition(id, null);
        return [x, y, width, height];
    }
    unpark() {
        if (!this.parked) {
            return;
        }
        const kwinClient = this.kwinClient;
        this.parked = false;
        setParkedPosition(String(kwinClient.internalId), null);
        const area = Workspace.clientArea(4 /* ClientAreaOption.FullScreenArea */, kwinClient.output, Clients.getKwinDesktopApprox(kwinClient));
        this.manipulatingGeometry.do(() => {
            kwinClient.frameGeometry = Qt.rect(area.x.round(), area.y.round(), kwinClient.frameGeometry.width.round(), kwinClient.frameGeometry.height.round());
        });
    }
    moveTransient(dx, dy, kwinDesktops) {
        if (this.stateManager.getState() instanceof ClientState.Floating) {
            if (Clients.isOnOneOfVirtualDesktops(this.kwinClient, kwinDesktops)) {
                const frame = this.kwinClient.frameGeometry;
                this.kwinClient.frameGeometry = Qt.rect(frame.x.round() + dx, frame.y.round() + dy, frame.width.round(), frame.height.round());
            }
            for (const transient of this.transients) {
                transient.moveTransient(dx, dy, kwinDesktops);
            }
        }
    }
    moveTransients(dx, dy) {
        for (const transient of this.transients) {
            transient.moveTransient(dx, dy, this.kwinClient.desktops);
        }
    }
    isGone() {
        return !Workspace.windows.includes(this.kwinClient);
    }
    focus(warp = true) {
        if (this.isGone()) {
            return;
        }
        KiriFocus.mark(this.kwinClient, !warp);
        activateWindow(this.kwinClient, "focus");
    }
    // the focus is on this window or on a dialog that belongs to it: its column is still the focused one (a dialog
    // is not in the strip, the window it belongs to is)
    isFocused() {
        return Workspace.activeWindow === this.kwinClient || this.transients.some(transient => transient.isFocused());
    }
    raise() {
        if (this.isGone()) {
            return;
        }
        Workspace.raiseWindow(this.kwinClient);
    }
    isMaximizeRequested() {
        const pending = this.maximizeAfterFullScreen;
        if (this.kwinClient.fullScreen && pending !== null) {
            return pending.horizontally && pending.vertically;
        }
        return this.getMaximizedMode() === 3 /* MaximizedMode.Maximized */;
    }
    setMaximize(horizontally, vertically) {
        if (this.kwinClient.fullScreen && this.kwinClient.fullScreenable) {
            this.maximizedMode ?? (this.maximizedMode = 0 /* MaximizedMode.Unmaximized */);
            this.maximizeAfterFullScreen = horizontally || vertically ? { horizontally, vertically } : null;
            return;
        }
        if (!this.kwinClient.maximizable) {
            this.maximizedMode = 0 /* MaximizedMode.Unmaximized */;
            return;
        }
        if (this.maximizedMode === undefined) {
            if (horizontally && vertically) {
                this.maximizedMode = 3 /* MaximizedMode.Maximized */;
            }
            else if (horizontally) {
                this.maximizedMode = 2 /* MaximizedMode.Horizontally */;
            }
            else if (vertically) {
                this.maximizedMode = 1 /* MaximizedMode.Vertically */;
            }
            else {
                this.maximizedMode = 0 /* MaximizedMode.Unmaximized */;
            }
        }
        if (horizontally || vertically) {
            this.maximizedSeen = true;
        }
        this.manipulatingGeometry.do(() => {
            this.kwinClient.setMaximize(vertically, horizontally);
        });
    }
    setFullScreen(fullScreen) {
        if (!this.kwinClient.fullScreenable) {
            return;
        }
        this.manipulatingGeometry.do(() => {
            this.kwinClient.fullScreen = fullScreen;
        });
    }
    holdDefaultWidthOnLeave() {
        this.holdDefaultWidth = true;
    }
    isHoldingDefaultWidth() {
        if (this.holdDefaultWidth && this.holdUntil !== 0 && Date.now() >= this.holdUntil) {
            this.holdDefaultWidth = false;
        }
        return this.holdDefaultWidth;
    }
    // the window's own border while Kiri hides its title bar (null: Kiri leaves the border alone)
    get ownNoBorder() {
        return this._ownNoBorder;
    }
    set ownNoBorder(noBorder) {
        this._ownNoBorder = noBorder;
        Clients.setOwnNoBorder(this.kwinClient, noBorder);
    }
    // the frame is what Kiri places; KWin ignores the change while the window is full-screen
    setNoBorder(noBorder) {
        if (this.kwinClient.noBorder === noBorder) {
            return;
        }
        this.manipulatingGeometry.do(() => {
            this.kwinClient.noBorder = noBorder;
        });
    }
    restoreTitlebar() {
        if (this.ownNoBorder !== null) {
            this.setNoBorder(this.ownNoBorder);
            this.ownNoBorder = null;
        }
    }
    getMaximizedMode() {
        return this.maximizedMode;
    }
    // where Kiri last put the window, if KWin moved it elsewhere (KWin keeps 100 px of a window on the screen);
    // `onlyMoved` is false for a size Kiri did not ask for
    getMovedByKwinFrom(newGeometry, oldGeometry) {
        const placed = this.lastPlacement;
        if (placed === null || (placed.x === newGeometry.x && placed.y === newGeometry.y)) {
            return null;
        }
        const keptSize = placed.width === newGeometry.width && placed.height === newGeometry.height;
        const sameSize = oldGeometry.width === newGeometry.width && oldGeometry.height === newGeometry.height;
        if (!keptSize && !sameSize && !this.answeredSizeRequest) {
            return null;
        }
        return {
            rect: Qt.rect(placed.x, placed.y, newGeometry.width, newGeometry.height),
            onlyMoved: keptSize || sameSize,
        };
    }
    isManipulatingGeometry(newGeometry) {
        if (newGeometry !== null && newGeometry === this.lastPlacement) {
            return true;
        }
        return this.manipulatingGeometry.isDoing();
    }
    addTransient(transient) {
        this.transients.push(transient);
    }
    removeTransient(transient) {
        const i = this.transients.indexOf(transient);
        if (i >= 0) {
            this.transients.splice(i, 1);
        }
    }
    ensureTransientsVisible(screenSize) {
        for (const transient of this.transients) {
            if (transient.stateManager.getState() instanceof ClientState.Floating) {
                transient.ensureVisible(screenSize);
                transient.ensureTransientsVisible(screenSize);
            }
        }
    }
    ensureVisible(screenSize) {
        if (!isOnShownDesktop(this.kwinClient)) {
            return;
        }
        const frame = roundQtRect(this.kwinClient.frameGeometry);
        if (frame.x < screenSize.x) {
            this.place(screenSize.x, frame.y, frame.width, frame.height);
        }
        else if (rectRight(frame) > rectRight(screenSize)) {
            this.place(rectRight(screenSize) - frame.width, frame.y, frame.width, frame.height);
        }
    }
    destroy(passFocus) {
        this.partialCommitDelayer.destroy();
        Clients.setOwnNoBorder(this.kwinClient, null);
        this.stateManager.destroy(passFocus);
        if (this.opacityApplied && this.kwinClient.opacity !== 1 && !this.isGone()) {
            this.kwinClient.opacity = 1; // a rule's opacity must not outlive the script
        }
        this.signalManager.destroy();
        if (this.rulesSignalManager !== null) {
            this.rulesSignalManager.destroy();
        }
        if (this.transientFor !== null) {
            this.transientFor.removeTransient(this);
        }
        for (const transient of this.transients) {
            transient.transientFor = null;
        }
        // last: handing the focus on (above) re-applies the rules of the windows that are still known, this one included
        setParkedPosition(String(this.kwinClient.internalId), null);
        setWindowOutput(String(this.kwinClient.internalId), null);
        setWindowOpacity(String(this.kwinClient.internalId), null);
        setWindowUrgent(String(this.kwinClient.internalId), false);
        setWindowDecorations(String(this.kwinClient.internalId), null);
        setWindowFloating(String(this.kwinClient.internalId), false);
    }
    static initSignalManager(client) {
        const manager = new SignalManager();
        manager.connect(client.kwinClient.fullScreenChanged, () => {
            client.leavingFullScreen = false;
            client.lastAnswer = null;
            client.refusal = null;
            if (client.kwinClient.fullScreen) {
                client.fullScreenSeen = true;
            }
            else {
                client.windowedFullScreen = false;
                const pending = client.maximizeAfterFullScreen;
                client.maximizeAfterFullScreen = null;
                if (pending !== null) {
                    client.setMaximize(pending.horizontally, pending.vertically);
                }
                client.holdUntil = Date.now() + ClientWrapper.holdDefaultWidthMs;
            }
        });
        const noteUrgent = () => setWindowUrgent(String(client.kwinClient.internalId), client.kwinClient.demandsAttention === true);
        manager.connect(client.kwinClient.demandsAttentionChanged, noteUrgent);
        noteUrgent();
        manager.connect(client.kwinClient.maximizedAboutToChange, (mode) => {
            client.lastAnswer = null;
            client.refusal = null;
            if (mode !== 0 /* MaximizedMode.Unmaximized */) {
                client.maximizedSeen = true;
            }
        });
        manager.connect(client.kwinClient.interactiveMoveResizeStarted, () => {
            // the sizes the user drags the window to are not answers to Kiri's last ask
            client.askedSize = null;
            client.awaitingCommit = false;
            client.lastAnswer = null;
            client.refusal = null;
        });
        manager.connect(client.kwinClient.frameGeometryChanged, () => {
            client.answeredSizeRequest = client.awaitingCommit;
            // KWin may show the asked size for a moment: only another size right after the ask counts
            // (while the user moves the window, its frame changes for each pointer motion: those are not answers either)
            if (client.askedSize !== null && !client.kwinClient.move && Date.now() - client.lastPlacementTime < ClientWrapper.maxAnswerDelayMs) {
                const frame = { width: client.kwinClient.frameGeometry.width.round(), height: client.kwinClient.frameGeometry.height.round() };
                if (client.awaitingCommit && client.isPartialCommit(frame)) {
                    return; // the position came first and the size follows
                }
                client.recordAnswer(frame);
            }
            client.awaitingCommit = false;
        });
        manager.connect(client.kwinClient.maximizedAboutToChange, (maximizedMode) => {
            if (maximizedMode !== 0 /* MaximizedMode.Unmaximized */ && client.kwinClient.tile !== null) {
                client.kwinClient.tile = null;
            }
            client.maximizedMode = maximizedMode;
        });
        return manager;
    }
}
ClientWrapper.holdDefaultWidthMs = 1000;
ClientWrapper.maxConfigureWaitMs = 100;
// a window that commits the new position at its old size first (Chromium) is not refusing; one that stays at its
// old size (a fixed-size window) is, once this has passed without another answer
ClientWrapper.partialCommitWaitMs = 500;
ClientWrapper.maxAnswerDelayMs = 1500;
ClientWrapper.snapToleranceHeight = 48;
var Clients;
(function (Clients) {
    const prohibitedClasses = [
        "ksmserver-logout-greeter",
        "xwaylandvideobridge",
    ];
    function isProhibitedClass(kwinClient) {
        return prohibitedClasses.includes(kwinClient.resourceClass);
    }
    Clients.isProhibitedClass = isProhibitedClass;
    // Plasma's own windows (notifications, OSDs, KRunner, the launcher and other popups) put themselves where they
    // belong, e.g. next to the panel, and the default window rules make them float, so Kiri must not move them.
    // So are windows hidden from the task bar (drop-down terminals like Yakuake): they sit where they chose.
    function placesItself(kwinClient) {
        return keepsOwnPlace(kwinClient) || kwinClient.skipTaskbar;
    }
    Clients.placesItself = placesItself;
    // placesItself, but a window that is only hidden from the task bar (picture-in-picture) still follows a window
    // rule's floating position and size
    function keepsOwnPlace(kwinClient) {
        return !(kwinClient.normalWindow || kwinClient.dialog) || !kwinClient.moveable ||
            isPlasmaShell(kwinClient) || /^(org\.kde\.)?yakuake$/.test(kwinClient.resourceClass);
    }
    Clients.keepsOwnPlace = keepsOwnPlace;
    // A borderless window of Plasma's shell, KRunner or the lock screen (panel settings, edit mode toolbars). Plasma's
    // windows with a title bar (a widget's or the wallpaper's settings) are ordinary windows that float.
    function isPlasmaShell(kwinClient) {
        return /^(org\.kde\.)?(krunner|kscreenlocker_greet)$/.test(kwinClient.resourceClass) ||
            (/^(org\.kde\.)?plasmashell$/.test(kwinClient.resourceClass) &&
                (ownNoBorder(kwinClient) || !(kwinClient.normalWindow || kwinClient.dialog)));
    }
    Clients.isPlasmaShell = isPlasmaShell;
    // the border windows have of their own while Kiri hides their title bars (ClientWrapper.ownNoBorder), by internalId
    const ownNoBorders = new Map();
    function setOwnNoBorder(kwinClient, noBorder) {
        const id = String(kwinClient.internalId);
        if (noBorder === null) {
            ownNoBorders.delete(id);
        }
        else {
            ownNoBorders.set(id, noBorder);
        }
    }
    Clients.setOwnNoBorder = setOwnNoBorder;
    // a title bar that Kiri took away still counts: the window stays what it was
    function ownNoBorder(kwinClient) {
        return ownNoBorders.get(String(kwinClient.internalId)) ?? kwinClient.noBorder;
    }
    // Plasma's shell and other transient UI (panels and their popups, the launcher, KRunner, notifications, OSDs, menus,
    // tooltips, the desktop, the lock screen): it keeps the keyboard focus, but the pointer never warps to it and it
    // does not scroll the strip. Only windows that are not apps, never a window that cannot be moved (a full-screen app).
    function isShellUi(kwinClient) {
        return kwinClient.dock || kwinClient.desktopWindow || kwinClient.popupWindow || kwinClient.appletPopup ||
            !(kwinClient.normalWindow || kwinClient.dialog) ||
            isPlasmaShell(kwinClient) ||
            isProhibitedClass(kwinClient);
    }
    Clients.isShellUi = isShellUi;
    // no application id and hidden from the task bar or without a title: a helper surface, not an app window (issue 109)
    function isPhantom(kwinClient) {
        return kwinClient.resourceClass === "" && (kwinClient.skipTaskbar || kwinClient.caption === "");
    }
    Clients.isPhantom = isPhantom;
    // KWin paints it with no opacity (xwaylandvideobridge's window): the overview shows nothing of it and never hit-tests it (issue 126)
    function isInvisible(kwinClient) {
        return kwinClient.opacity <= 0;
    }
    Clients.isInvisible = isInvisible;
    // Plasma's own UI that Kiri never treats as a window: not an app's utility or tool window
    function isPlasmaUi(kwinClient) {
        return kwinClient.dock || kwinClient.desktopWindow || kwinClient.popupWindow || kwinClient.appletPopup ||
            kwinClient.notification === true || kwinClient.criticalNotification === true || kwinClient.onScreenDisplay === true ||
            isPlasmaShell(kwinClient);
    }
    Clients.isPlasmaUi = isPlasmaUi;
    // the window of Kiri's own settings page (opened by the settings-toggle shortcut): it floats above the strip, centered.
    // kcmshell6 gives a settings page the window class of its plugin (its caption is only "kcmshell6" at first)
    function isKiriSettings(kwinClient) {
        return /^(org\.kde\.)?kcm_kiri$/.test(kwinClient.resourceClass);
    }
    Clients.isKiriSettings = isKiriSettings;
    // a window KWin cannot resize (Wine windows without a resizable frame, fixed-size games) can still be tiled, like
    // niri tiles them: it opens floating by default (isFixedSize), and the user's toggle or a window rule tiles it at its
    // own size
    function canTileEver(kwinClient) {
        // full-screen windows may become movable after exiting full-screen mode
        return (kwinClient.moveable || kwinClient.fullScreen) &&
            !kwinClient.popupWindow &&
            !prohibitedClasses.includes(kwinClient.resourceClass);
    }
    Clients.canTileEver = canTileEver;
    function isFixedSize(kwinClient) {
        return !kwinClient.resizeable && !kwinClient.fullScreen;
    }
    Clients.isFixedSize = isFixedSize;
    function canTileNow(kwinClient) {
        return canTileEver(kwinClient) &&
            !kwinClient.minimized &&
            kwinClient.desktops.length === 1 &&
            kwinClient.activities.length === 1;
    }
    Clients.canTileNow = canTileNow;
    function makeTileable(kwinClient) {
        if (kwinClient.minimized) {
            kwinClient.minimized = false;
        }
        if (kwinClient.desktops.length !== 1) {
            kwinClient.desktops = [currentDesktopOn(kwinClient.output)];
        }
        if (kwinClient.activities.length !== 1) {
            kwinClient.activities = [Workspace.currentActivity];
        }
    }
    Clients.makeTileable = makeTileable;
    function getKwinDesktopApprox(kwinClient) {
        const desktop = kwinDesktopApprox(kwinClient);
        // KWin may still name a desktop it has removed (as a window's or the current one) before it moves them on
        return Workspace.desktops.includes(desktop) || Workspace.desktops.length === 0 ? desktop : Workspace.desktops[0];
    }
    Clients.getKwinDesktopApprox = getKwinDesktopApprox;
    function kwinDesktopApprox(kwinClient) {
        switch (kwinClient.desktops.length) {
            case 0:
                return currentDesktopOn(kwinClient.output);
            case 1:
                return kwinClient.desktops[0];
            default:
                if (kwinClient.desktops.includes(currentDesktopOn(kwinClient.output))) {
                    return currentDesktopOn(kwinClient.output);
                }
                else {
                    return kwinClient.desktops[0];
                }
        }
    }
    function isFullScreenGeometry(kwinClient) {
        const fullScreenArea = Workspace.clientArea(4 /* ClientAreaOption.FullScreenArea */, kwinClient.output, getKwinDesktopApprox(kwinClient));
        return kwinClient.clientGeometry.width.round() >= fullScreenArea.width &&
            kwinClient.clientGeometry.height.round() >= fullScreenArea.height;
    }
    Clients.isFullScreenGeometry = isFullScreenGeometry;
    // right after a window leaves full-screen mode its frame still covers the screen, but the title bar is back,
    // so `isFullScreenGeometry` is already false: such a frame is KWin's, not the size the window wants to tile at
    function isFrameFullScreenSize(kwinClient) {
        const fullScreenArea = Workspace.clientArea(4 /* ClientAreaOption.FullScreenArea */, kwinClient.output, getKwinDesktopApprox(kwinClient));
        return kwinClient.frameGeometry.width.round() >= fullScreenArea.width &&
            kwinClient.frameGeometry.height.round() >= fullScreenArea.height;
    }
    Clients.isFrameFullScreenSize = isFrameFullScreenSize;
    function isOnVirtualDesktop(kwinClient, kwinDesktop) {
        return kwinClient.desktops.length === 0 || kwinClient.desktops.includes(kwinDesktop);
    }
    Clients.isOnVirtualDesktop = isOnVirtualDesktop;
    function isOnOneOfVirtualDesktops(kwinClient, kwinDesktops) {
        return kwinClient.desktops.length === 0 || kwinClient.desktops.some(d => kwinDesktops.includes(d));
    }
    Clients.isOnOneOfVirtualDesktops = isOnOneOfVirtualDesktops;
})(Clients || (Clients = {}));
// like niri, every output has a strip of columns of its own; a desktop of Kiri is a KWin desktop on one output
class DesktopManager {
    constructor(pinManager, profiles, focusPasser, desktopFilter, getFocusedOutputName = () => null) {
        this.pinManager = pinManager;
        this.profiles = profiles;
        this.focusPasser = focusPasser;
        this.desktopFilter = desktopFilter;
        this.getFocusedOutputName = getFocusedOutputName;
        this.forcedOutputName = null;
        this.lastFocusedOutputName = null;
        // KWin builds the list of screens at every read: it is read again when the outputs change
        this.screenList = [];
        // like niri, an output that comes back is the same one when its make, model and serial are: a dock or a hub may give
        // the connector another name (DP-5 then DP-7)
        this.identities = new Map();
        this.pinManager = pinManager;
        this.desktops = new Map();
        this.kwinActivities = new Set(Workspace.activities);
        this.kwinDesktops = new Set(Workspace.desktops);
        this.screenList = Workspace.screens;
        this.rememberIdentities();
    }
    rememberIdentities() {
        for (const screen of this.screenList) {
            const ids = LayoutProfiles.outputIds(screen, screen.name);
            if (ids.length > 1) {
                this.identities.set(screen.name, ids[1]);
            }
        }
    }
    // the output that is the one called `name` before, under another name: only a new name, and only a single one
    renamedOutput(name, screens, newNames) {
        const identity = this.identities.get(name);
        if (identity === undefined) {
            return null;
        }
        const found = screens.filter(screen => newNames.has(screen.name) && LayoutProfiles.outputIds(screen, screen.name)[1] === identity);
        return found.length === 1 ? found[0].name : null;
    }
    hasScreen(name) {
        if (this.screenList.some(screen => screen.name === name)) {
            return true;
        }
        this.screenList = Workspace.screens;
        return this.screenList.some(screen => screen.name === name);
    }
    getOutputCount() {
        return this.screenList.length;
    }
    existingOutputName(name) {
        if (name !== undefined && this.hasScreen(name)) {
            return name;
        }
        return this.activeOutputName();
    }
    activeOutputName() {
        const wanted = this.forcedOutputName ?? this.getFocusedOutputName();
        if (wanted !== null && this.hasScreen(wanted)) {
            return wanted;
        }
        const active = Workspace.activeScreen;
        const screens = this.screenList;
        if (active !== undefined && active !== null && (screens.length === 0 || this.hasScreen(active.name))) {
            return active.name;
        }
        return screens.length > 0 ? screens[0].name : "";
    }
    getActiveOutputName() {
        return this.activeOutputName();
    }
    setForcedOutput(outputName) {
        this.forcedOutputName = outputName;
    }
    getForcedOutputName() {
        return this.forcedOutputName;
    }
    // the output that had the focus last, as the focus changes; a new window that KWin has activated already is not it
    rememberFocusedOutput(outputName) {
        this.lastFocusedOutputName = outputName;
    }
    // where a new window goes: niri opens it on the focused monitor, not on the one under the pointer (KWin's pick).
    // null when the focused output is not known or the window is where it should be.
    outputForNewWindow(kwinClient) {
        if (this.screenList.length < 2) {
            return null;
        }
        let name = this.forcedOutputName;
        if (name === null) {
            name = (Workspace.activeWindow !== null && Workspace.activeWindow !== kwinClient ? this.getFocusedOutputName() : null) ?? this.lastFocusedOutputName;
        }
        if (name === null || !this.hasScreen(name) || kwinClient.output?.name === name) {
            return null;
        }
        return name;
    }
    resolveScreen(outputName) {
        const found = this.screenList.find(screen => screen.name === outputName);
        if (found !== undefined) {
            return found;
        }
        this.screenList = Workspace.screens;
        return this.screenList.find(screen => screen.name === outputName) ?? Workspace.activeScreen ?? this.screenList[0];
    }
    getDesktop(activity, kwinDesktop, outputName) {
        if (!this.desktopFilter.shouldWorkOnDesktop(kwinDesktop)) {
            return undefined;
        }
        // KWin may still name a desktop it has just removed (the current desktop, or a window's) before it says so
        if (!Workspace.desktops.includes(kwinDesktop)) {
            return undefined;
        }
        const name = this.existingOutputName(outputName);
        const desktopKey = DesktopManager.getDesktopKey(activity, kwinDesktop, name);
        const desktop = this.desktops.get(desktopKey);
        if (desktop !== undefined) {
            return desktop;
        }
        else {
            return this.addDesktop(activity, kwinDesktop, name);
        }
    }
    getOutputByName(name) {
        return this.resolveScreen(name);
    }
    // the focused output, as an output
    getFocusedOutput() {
        return this.resolveScreen(this.activeOutputName());
    }
    // the KWin desktop shown on the focused output
    getCurrentKwinDesktop() {
        return currentDesktopOn(this.getFocusedOutput());
    }
    getCurrentDesktop() {
        return this.getDesktop(Workspace.currentActivity, this.getCurrentKwinDesktop());
    }
    getDesktopInCurrentActivity(kwinDesktop, outputName) {
        return this.getDesktop(Workspace.currentActivity, kwinDesktop, outputName);
    }
    getDesktopForClient(kwinClient, outputName) {
        if (kwinClient.activities.length !== 1 || kwinClient.desktops.length !== 1) {
            return undefined;
        }
        return this.getDesktop(kwinClient.activities[0], kwinClient.desktops[0], outputName ?? kwinClient.output?.name);
    }
    addDesktop(activity, kwinDesktop, outputName) {
        const desktopKey = DesktopManager.getDesktopKey(activity, kwinDesktop, outputName);
        const desktop = new Desktop(kwinDesktop, this.pinManager, desktop => this.getProfile(desktop), outputName, () => this.resolveScreen(outputName), () => this.getOutputCount(), this.focusPasser);
        this.desktops.set(desktopKey, desktop);
        return desktop;
    }
    getProfile(desktop) {
        if (this.profiles.isEmpty()) {
            return this.profiles.getBase();
        }
        const screen = this.screenList.find(item => item.name === desktop.outputName);
        return this.profiles.resolve(desktop.kwinDesktop.name, LayoutProfiles.outputIds(screen, desktop.outputName));
    }
    static getDesktopKey(activity, kwinDesktop, outputName) {
        return activity + "|" + kwinDesktop.id + "|" + outputName;
    }
    updateActivities() {
        const newActivities = new Set(Workspace.activities);
        for (const activity of this.kwinActivities) {
            if (!newActivities.has(activity)) {
                this.removeActivity(activity);
            }
        }
        this.kwinActivities = newActivities;
    }
    updateDesktops() {
        const newDesktops = new Set(Workspace.desktops);
        for (const desktop of this.kwinDesktops) {
            if (!newDesktops.has(desktop)) {
                this.removeKwinDesktop(desktop);
            }
        }
        // KWin has already deleted a removed desktop when it says so, and its id can no longer be read: whatever still
        // points at a desktop that is gone goes too, or the next layout pass asks KWin about a dead object
        for (const [key, desktop] of Array.from(this.desktops)) {
            if (!newDesktops.has(desktop.kwinDesktop)) {
                desktop.destroy();
                this.desktops.delete(key);
            }
        }
        this.kwinDesktops = newDesktops;
    }
    // niri's focus-monitor-*: the output next to the active one in a direction. Like niri, only an output that overlaps
    // the active one in the other axis counts (side by side outputs are not above or below each other); the nearest wins
    getOutputInDirection(fromName, dx, dy) {
        const areaOf = (screen) => Workspace.clientArea(7 /* ClientAreaOption.ScreenArea */, screen, currentDesktopOn(screen));
        const from = Workspace.screens.find(screen => screen.name === fromName);
        if (from === undefined) {
            return null;
        }
        const fromArea = areaOf(from);
        const origin = { x: fromArea.x + fromArea.width / 2, y: fromArea.y + fromArea.height / 2 };
        let best = null;
        let bestAlong = Infinity;
        for (const screen of Workspace.screens) {
            if (screen === from) {
                continue;
            }
            const area = areaOf(screen);
            const along = (area.x + area.width / 2 - origin.x) * dx + (area.y + area.height / 2 - origin.y) * dy;
            const overlaps = dx !== 0
                ? area.y < fromArea.y + fromArea.height && area.y + area.height > fromArea.y
                : area.x < fromArea.x + fromArea.width && area.x + area.width > fromArea.x;
            if (along > 0 && overlaps && along < bestAlong) {
                bestAlong = along;
                best = screen;
            }
        }
        return best;
    }
    getAdjacentOutput(fromName, step) {
        const screens = Workspace.screens;
        const index = screens.findIndex(screen => screen.name === fromName);
        if (index < 0 || screens.length < 2) {
            return null;
        }
        return screens[(index + step + screens.length) % screens.length];
    }
    moveAllColumns(from, to, home) {
        for (const column of from.grid.getColumns()) {
            if (home !== undefined && column.homeOutput === undefined) {
                column.homeOutput = home;
            }
            column.moveToGrid(to.grid, to.grid.getLastColumn(), 0 /* FocusPassing.Type.None */);
        }
    }
    // like niri, the strips of an output that is gone are added to another output and go back when it reappears
    onScreensChanged() {
        const screens = Workspace.screens;
        this.screenList = screens;
        const names = new Set(screens.map(screen => screen.name));
        if (names.size === 0) {
            return;
        }
        const newNames = new Set(screens.map(screen => screen.name).filter(name => !this.identities.has(name)));
        const active = Workspace.activeWindow;
        const survivor = screens.some(screen => screen.name === Workspace.activeScreen?.name) ? Workspace.activeScreen.name : screens[0].name;
        for (const [key, desktop] of Array.from(this.desktops)) {
            if (names.has(desktop.outputName)) {
                continue;
            }
            const [activity] = key.split("|");
            const renamed = this.renamedOutput(desktop.outputName, screens, newNames);
            const target = this.getDesktop(activity, desktop.kwinDesktop, renamed ?? survivor);
            if (target !== undefined && target !== desktop) {
                this.moveAllColumns(desktop, target, renamed === null ? desktop.outputName : undefined);
            }
            if (desktop.grid.getColumns().length === 0) {
                desktop.destroy();
                this.desktops.delete(key);
            }
        }
        for (const [key, desktop] of Array.from(this.desktops)) {
            const [activity] = key.split("|");
            for (const column of desktop.grid.getColumns()) {
                const home = column.homeOutput === undefined || names.has(column.homeOutput) ? column.homeOutput : this.renamedOutput(column.homeOutput, screens, newNames) ?? undefined;
                if (home === undefined || home === desktop.outputName || !names.has(home)) {
                    continue;
                }
                const target = this.getDesktop(activity, desktop.kwinDesktop, home);
                if (target !== undefined) {
                    column.homeOutput = undefined;
                    column.moveToGrid(target.grid, target.grid.getLastColumn(), 0 /* FocusPassing.Type.None */);
                }
            }
        }
        this.rememberIdentities();
        if (active !== null && Workspace.activeWindow !== active && !active.minimized) {
            activateWindow(active, "screens-changed");
        }
        if (active !== null) {
            this.keepInView(active);
            this.followActiveOutput(active);
        }
        this.forcedOutputName = null;
    }
    // KWin's active output only follows the pointer, so it goes to the output of the focused window
    followActiveOutput(kwinClient) {
        for (const desktop of this.desktops.values()) {
            if (desktop.grid.getColumns().some(column => column.getWindows().some(w => w.client.kwinClient === kwinClient))) {
                const output = Workspace.screens.find(screen => screen.name === desktop.outputName);
                if (output !== undefined && output !== Workspace.activeScreen) {
                    const area = Workspace.clientArea(7 /* ClientAreaOption.ScreenArea */, output, currentDesktopOn(output));
                    warpPointerTo(Math.round(area.x + area.width / 2), Math.round(area.y + area.height / 2));
                }
                return;
            }
        }
    }
    keepInView(kwinClient) {
        for (const desktop of this.desktops.values()) {
            for (const column of desktop.grid.getColumns()) {
                const window = column.getWindows().find(w => w.client.kwinClient === kwinClient);
                if (window !== undefined) {
                    column.onWindowFocused(window);
                    return;
                }
            }
        }
    }
    gatherOnOutput(outputName) {
        for (const [key, desktop] of Array.from(this.desktops)) {
            if (desktop.outputName === outputName) {
                continue;
            }
            const [activity] = key.split("|");
            // with a desktop per screen, what another output shows now stays visible on this one
            const source = Workspace.screens.find(screen => screen.name === desktop.outputName);
            const shownElsewhere = source !== undefined && activity === Workspace.currentActivity
                && desktop.kwinDesktop === currentDesktopOn(source);
            const targetDesktop = shownElsewhere ? currentDesktopOn(Workspace.screens.find(screen => screen.name === outputName)) : desktop.kwinDesktop;
            const target = this.getDesktop(activity, targetDesktop, outputName);
            if (target !== undefined && target !== desktop) {
                for (const column of desktop.grid.getColumns()) {
                    column.homeOutput = undefined;
                    column.moveToGrid(target.grid, target.grid.getLastColumn(), 0 /* FocusPassing.Type.None */);
                }
            }
        }
        this.forcedOutputName = outputName;
    }
    removeActivity(activity) {
        for (const kwinDesktop of this.kwinDesktops) {
            this.destroyDesktop(activity, kwinDesktop);
        }
    }
    removeKwinDesktop(kwinDesktop) {
        for (const activity of this.kwinActivities) {
            this.destroyDesktop(activity, kwinDesktop);
        }
    }
    destroyDesktop(activity, kwinDesktop) {
        const prefix = activity + "|" + kwinDesktop.id + "|";
        for (const [key, desktop] of Array.from(this.desktops)) {
            if (key.startsWith(prefix)) {
                desktop.destroy();
                this.desktops.delete(key);
            }
        }
    }
    destroy() {
        for (const desktop of this.desktops.values()) {
            desktop.destroy();
        }
    }
    *getKeyedDesktops() {
        for (const entry of this.desktops) {
            yield entry;
        }
    }
    getDesktopByKey(key) {
        return this.desktops.get(key);
    }
    *getAllDesktops() {
        for (const desktop of this.desktops.values()) {
            yield desktop;
        }
    }
    *getOutputDesktops(activity, kwinDesktop) {
        const prefix = activity + "|" + kwinDesktop.id + "|";
        for (const [key, desktop] of this.desktops) {
            if (key.startsWith(prefix)) {
                yield desktop;
            }
        }
    }
    getDesktopsForClient(kwinClient) {
        const desktops = this.getDesktops(kwinClient.activities, kwinClient.desktops); // workaround for QTBUG-109880
        return desktops;
    }
    *getDesktops(activities, kwinDesktops) {
        const matchedActivities = activities.length > 0 ? activities : this.kwinActivities.keys();
        const matchedDesktops = kwinDesktops.length > 0 ? kwinDesktops : this.kwinDesktops.keys();
        for (const matchedActivity of matchedActivities) {
            for (const matchedDesktop of matchedDesktops) {
                for (const desktop of this.getOutputDesktops(matchedActivity, matchedDesktop)) {
                    yield desktop;
                }
            }
        }
    }
}
// niri's dnd-edge-view-scroll: while a window is dragged, the pointer within `trigger-width` of the left or right edge
// scrolls the columns, faster towards the screen edge, after it has stayed in the zone for `delay-ms`
class DndEdgeScroll {
    constructor(config, cursor, desktop, scrolled) {
        this.config = config;
        this.cursor = cursor;
        this.desktop = desktop;
        this.scrolled = scrolled;
        this.running = false;
        this.last = 0;
        this.nonzeroSince = null;
        this.ticking = false;
        this.timer = new Delayer(DndEdgeScroll.INTERVAL_MS, () => this.tick(Date.now()));
    }
    start() {
        this.running = true;
        this.last = Date.now();
        this.nonzeroSince = null;
        this.timer.run();
    }
    stop() {
        this.running = false;
        this.timer.stop();
        this.timer.destroy();
    }
    // -1..1 times the trigger-zone depth: negative at the left edge, positive at the right, 0 in the middle
    static normalizedDelta(x, workingX, workingWidth, triggerWidth) {
        x = Math.max(0, Math.min(workingWidth, x - workingX));
        triggerWidth = Math.max(0, Math.min(workingWidth / 2, triggerWidth));
        if (triggerWidth < 0.01) {
            return 0;
        }
        let delta = 0;
        if (x < triggerWidth) {
            delta = -(triggerWidth - x);
        }
        else if (workingWidth - x < triggerWidth) {
            delta = triggerWidth - (workingWidth - x);
        }
        return delta / triggerWidth;
    }
    // one step; returns the scroll (grid px) it applied
    tick(now) {
        if (!this.running || this.ticking) {
            return 0;
        }
        this.ticking = true; // the test mock fires a timer at once when it is restarted
        try {
            this.timer.run();
            return this.step(now);
        }
        finally {
            this.ticking = false;
        }
    }
    step(now) {
        const timeDelta = Math.max(0, (now - this.last) / 1000);
        this.last = now;
        const desktop = this.desktop();
        if (desktop === undefined) {
            return 0;
        }
        const area = desktop.tilingArea;
        const workingX = desktop.getWorkingLeft();
        const delta = DndEdgeScroll.normalizedDelta(this.cursor().x, workingX, desktop.getWorkingWidth(), this.config.dndEdgeViewScrollTriggerWidth);
        if (delta === 0) {
            this.nonzeroSince = null;
            return 0;
        }
        if (this.nonzeroSince === null) {
            this.nonzeroSince = now;
        }
        if (now - this.nonzeroSince < this.config.dndEdgeViewScrollDelay) {
            return 0;
        }
        const lastColumn = desktop.grid.getLastColumn();
        // niri lets the view go one screen past either end of the columns
        const min = -desktop.getWorkingWidth();
        const max = lastColumn === null ? 0 : lastColumn.getRight() - workingX + area.x;
        const target = Math.max(min, Math.min(max, desktop.getScrollX() + delta * timeDelta * this.config.dndEdgeViewScrollMaxSpeed));
        const amount = target - desktop.getScrollX();
        if (amount !== 0) {
            desktop.setScroll(target, true);
            this.scrolled();
        }
        return amount;
    }
}
DndEdgeScroll.INTERVAL_MS = 16;
// niri's workspaces on KWin's virtual desktops: one empty desktop at the bottom (and at the top with empty-workspace-
// above-first), empty ones in between removed, named ones kept; nothing is added or removed while a desktop switch
// animates, because KWin's effects stop their animation then
class DynamicDesktops {
    constructor(config, isOccupied, savedNamed = [], onReplaced = () => { }) {
        this.config = config;
        this.isOccupied = isOccupied;
        this.onReplaced = onReplaced;
        this.lastSwitch = -Infinity;
        this.reserved = null;
        this.suspended = false;
        this.namedSynced = false;
        this.cleanupArmed = false;
        this.touched = false;
        this.rows = -1;
        // closed windows KWin may still list in Workspace.windows while windowRemoved runs
        this.gone = new Set();
        this.named = new Set(savedNamed);
        this.cleanupDelayer = new Delayer(DynamicDesktops.CLEANUP_DELAY, () => {
            this.cleanupArmed = false;
            this.cleanup();
        });
    }
    destroy() {
        this.cleanupDelayer.destroy();
    }
    static parseNames(text) {
        text = text.trim();
        if (text === "") {
            return [];
        }
        let names;
        try {
            const parsed = JSON.parse(text);
            names = Array.isArray(parsed) ? parsed : [parsed];
        }
        catch (error) {
            names = text.split(",");
        }
        const result = [];
        for (const name of names) {
            if (typeof name === "string" && name.trim() !== "" && !result.includes(name.trim())) {
                result.push(name.trim());
            }
        }
        return result;
    }
    isNamed(kwinDesktop) {
        return this.named.has(kwinDesktop.id);
    }
    // niri's has_windows_or_name, negated; windows Kiri does not manage count too
    isEmpty(kwinDesktop) {
        if (this.named.has(kwinDesktop.id) || this.isOccupied(kwinDesktop)) {
            return false;
        }
        return !Workspace.windows.some(kwinClient => !this.gone.has(kwinClient) &&
            (kwinClient.normalWindow || kwinClient.dialog) && !kwinClient.desktopWindow && !kwinClient.dock &&
            kwinClient.desktops.length > 0 && kwinClient.desktops.includes(kwinDesktop));
    }
    onWindowRemoved(kwinClient) {
        this.gone.add(kwinClient);
        for (const old of [...this.gone]) {
            if (!Workspace.windows.includes(old)) {
                this.gone.delete(old);
            }
        }
    }
    findByName(name) {
        const desktops = Workspace.desktops;
        return desktops.find(desktop => this.named.has(desktop.id) && desktop.name === name) ?? desktops.find(desktop => desktop.name === name);
    }
    captureNamed() {
        const ids = new Set(Workspace.desktops.map(desktop => desktop.id));
        return [...this.named].filter(id => ids.has(id));
    }
    static freeName() {
        const names = new Set(Workspace.desktops.map(desktop => desktop.name));
        let n = Workspace.desktops.length + 1;
        while (names.has("Desktop " + n)) {
            n++;
        }
        return "Desktop " + n;
    }
    // an unnamed desktop is called after its place, Desktop 1, Desktop 2 ..., like niri's workspace index: KWin keeps
    // the name a desktop got when it was made, so removing or adding one above leaves "Desktop 2" under "Desktop 4";
    // names someone chose (set-workspace-name, or any name that is not "Desktop N") stay
    renumber() {
        const desktops = Workspace.desktops;
        const taken = new Set(desktops.filter(desktop => !this.isAutoNamed(desktop)).map(desktop => desktop.name));
        desktops.forEach((desktop, i) => {
            const name = "Desktop " + (i + 1);
            if (this.isAutoNamed(desktop) && desktop.name !== name && !taken.has(name)) {
                desktop.name = name;
            }
        });
    }
    isAutoNamed(kwinDesktop) {
        return !this.named.has(kwinDesktop.id) && /^Desktop \d+$/.test(kwinDesktop.name);
    }
    update() {
        if (this.suspended) {
            return;
        }
        this.suspended = true;
        try {
            this.syncNamed();
            if (this.config.enabled) {
                if (this.switchRunning()) {
                    this.armCleanup();
                }
                else {
                    this.ensureEmptyDesktops();
                    this.removeExtraTrailing();
                    this.armCleanup();
                }
            }
            this.publishRows();
        }
        finally {
            this.suspended = false;
        }
    }
    syncNamed() {
        if (this.namedSynced || Workspace.desktops.length === 0) {
            return;
        }
        this.namedSynced = true;
        const ids = new Set(Workspace.desktops.map(desktop => desktop.id));
        this.named = new Set([...this.named].filter(id => ids.has(id)));
        let position = 0;
        for (const name of this.config.names) {
            let desktop = Workspace.desktops.find(candidate => candidate.name === name);
            if (desktop === undefined) {
                Workspace.createDesktop(Math.min(position, Workspace.desktops.length), name);
                desktop = Workspace.desktops.find(candidate => candidate.name === name);
                this.touched = true;
            }
            if (desktop !== undefined) {
                this.named.add(desktop.id);
                position = Math.max(position, Workspace.desktops.indexOf(desktop) + 1);
            }
        }
    }
    // niri's monitor.rs: a window on the last desktop makes a new empty one below it, at once
    ensureEmptyDesktops() {
        let desktops = Workspace.desktops;
        if (desktops.length === 0) {
            return;
        }
        if (!this.isEmpty(desktops[desktops.length - 1])) {
            log("dynamic desktops: new empty desktop at the bottom");
            Workspace.createDesktop(desktops.length, DynamicDesktops.freeName());
            this.touched = true;
            desktops = Workspace.desktops;
        }
        if (this.config.emptyAbove && !this.isEmpty(desktops[0])) {
            log("dynamic desktops: new empty desktop at the top");
            Workspace.createDesktop(0, DynamicDesktops.freeName());
            this.touched = true;
        }
    }
    // Not niri (it keeps both until the next switch), the owner's choice: when the desktop above the empty bottom one
    // becomes empty while it is shown (its last window closed or moved away), the bottom one is extra and goes at once,
    // so there is only ever one empty desktop at the end
    extraTrailing() {
        const desktops = Workspace.desktops;
        if (desktops.length < 2 || (this.config.emptyAbove && desktops.length === 2)) {
            return null;
        }
        const last = desktops[desktops.length - 1];
        const above = desktops[desktops.length - 2];
        if (this.isEmpty(last) && this.isEmpty(above) && isDesktopShownAnywhere(above) && !isDesktopShownAnywhere(last) && !this.isReserved(last)) {
            return last;
        }
        return null;
    }
    removeExtraTrailing() {
        for (let desktop = this.extraTrailing(); desktop !== null; desktop = this.extraTrailing()) {
            log("dynamic desktops: removing the extra empty desktop at the bottom", desktop.name);
            Workspace.removeDesktop(desktop);
            this.touched = true;
        }
    }
    isReserved(kwinDesktop) {
        return this.reserved !== null && this.reserved.id === kwinDesktop.id && Date.now() < this.reserved.until;
    }
    releaseReserved() {
        this.reserved = null;
    }
    removable() {
        const desktops = Workspace.desktops;
        const result = [];
        for (let i = desktops.length - 2; i >= (this.config.emptyAbove ? 1 : 0); i--) {
            if (!isDesktopShownAnywhere(desktops[i]) && this.isEmpty(desktops[i]) && !this.isReserved(desktops[i])) {
                result.push(desktops[i]);
            }
        }
        return result;
    }
    switchRunning() {
        return Date.now() - this.lastSwitch < DynamicDesktops.CLEANUP_DELAY - 50;
    }
    needsEmptyDesktops() {
        const desktops = Workspace.desktops;
        return desktops.length > 0 && (!this.isEmpty(desktops[desktops.length - 1]) || (this.config.emptyAbove && !this.isEmpty(desktops[0])));
    }
    armCleanup() {
        if (this.cleanupArmed || !this.config.enabled) {
            return;
        }
        if (this.removable().length > 0 || this.extraTrailing() !== null || this.allEmptyAboveFirst() || (this.switchRunning() && this.needsEmptyDesktops())) {
            this.cleanupArmed = true;
            this.cleanupDelayer.run();
        }
    }
    onDesktopChanged() {
        this.lastSwitch = Date.now();
        if (this.cleanupArmed) {
            this.cleanupDelayer.run();
        }
    }
    allEmptyAboveFirst() {
        const desktops = Workspace.desktops;
        return this.config.emptyAbove && desktops.length === 2 && this.isEmpty(desktops[0]) && this.isEmpty(desktops[1]);
    }
    // niri's clean_up_workspaces; the ids of the desktops that stay are untouched
    cleanup() {
        if (!this.config.enabled) {
            return;
        }
        const wasSuspended = this.suspended;
        this.suspended = true;
        try {
            this.ensureEmptyDesktops();
            this.removeExtraTrailing();
            for (const desktop of this.removable()) {
                log("dynamic desktops: removing the empty desktop", desktop.name);
                Workspace.removeDesktop(desktop);
            }
            if (this.allEmptyAboveFirst()) {
                const [first, second] = Workspace.desktops;
                for (const output of Workspace.screens) {
                    if (currentDesktopOn(output) === second) {
                        gotoDesktop(first, "dynamic-desktops", output);
                    }
                }
                Workspace.removeDesktop(second);
            }
            this.publishRows();
        }
        finally {
            this.suspended = wasSuspended;
        }
    }
    publishRows() {
        this.renumber();
        const count = Workspace.desktops.length;
        if ((this.config.enabled || this.touched) && count !== this.rows) {
            this.rows = count;
            setDesktopRows(count);
        }
    }
    // niri: a number past the last workspace goes to the last one, the empty one at the bottom
    clampIndex(index) {
        return this.config.enabled ? Math.min(index, Workspace.desktops.length - 1) : index;
    }
    setName(name) {
        name = name.trim();
        const current = Workspace.currentDesktop;
        if (name === "" || (this.findByName(name) !== undefined && this.findByName(name) !== current)) {
            return;
        }
        current.name = name;
        this.named.add(current.id);
    }
    unsetName() {
        const current = Workspace.currentDesktop;
        if (!this.named.delete(current.id)) {
            return;
        }
        current.name = DynamicDesktops.freeName();
        this.renumber();
    }
    // niri's move-workspace-up/down, emulated: KWin cannot reorder desktops, so the neighbour is replaced by a new
    // desktop with its name on the other side
    moveCurrent(desktopManager, step) {
        const desktops = Workspace.desktops;
        const index = desktops.indexOf(Workspace.currentDesktop);
        const neighborIndex = index + step;
        if (index < 0 || neighborIndex < 0 || neighborIndex >= desktops.length) {
            return false;
        }
        const neighbor = desktops[neighborIndex];
        const before = new Set(desktops);
        const wasSuspended = this.suspended;
        this.suspended = true;
        try {
            Workspace.createDesktop(step > 0 ? index : index + 1, neighbor.name);
            const replacement = Workspace.desktops.find(desktop => !before.has(desktop));
            if (replacement === undefined) {
                return false;
            }
            for (const from of Array.from(desktopManager.getOutputDesktops(Workspace.currentActivity, neighbor))) {
                const to = desktopManager.getDesktopInCurrentActivity(replacement, from.outputName);
                if (to !== undefined) {
                    const scrollX = from.getScrollX();
                    from.grid.evacuate(to.grid);
                    to.setScroll(scrollX, true);
                }
            }
            for (const kwinClient of Workspace.windows) {
                if (kwinClient.desktops.includes(neighbor)) {
                    kwinClient.desktops = kwinClient.desktops.map(desktop => desktop === neighbor ? replacement : desktop);
                }
            }
            if (this.named.delete(neighbor.id)) {
                this.named.add(replacement.id);
            }
            this.onReplaced(neighbor, replacement);
            Workspace.removeDesktop(neighbor);
            this.renumber();
            return true;
        }
        finally {
            this.suspended = wasSuspended;
        }
    }
    moveCurrentToIndex(desktopManager, index) {
        const target = Math.max(0, Math.min(index, Workspace.desktops.length - 1));
        for (let guard = 0; guard < 1000; guard++) {
            const now = Workspace.desktops.indexOf(Workspace.currentDesktop);
            if (now < 0 || now === target || !this.moveCurrent(desktopManager, now < target ? 1 : -1)) {
                return;
            }
        }
    }
    // niri's add_or_reuse_empty_workspace_at
    emptyDesktopNextToCurrent(below) {
        let desktops = Workspace.desktops;
        const index = below ? desktops.indexOf(Workspace.currentDesktop) + 1 : desktops.indexOf(Workspace.currentDesktop);
        if (index < 0) {
            return null;
        }
        if (this.config.emptyAbove && index === 0 && this.isEmpty(desktops[0])) {
            return 0;
        }
        if (desktops.length - 1 <= index && this.isEmpty(desktops[desktops.length - 1])) {
            return desktops.length - 1;
        }
        const wasSuspended = this.suspended;
        this.suspended = true;
        try {
            Workspace.createDesktop(Math.min(index, desktops.length), DynamicDesktops.freeName());
            this.touched = true;
            this.renumber();
        }
        finally {
            this.suspended = wasSuspended;
        }
        desktops = Workspace.desktops;
        const made = desktops[Math.min(index, desktops.length - 1)];
        this.reserved = { id: made.id, until: Date.now() + 3000 };
        return Math.min(index, desktops.length - 1);
    }
}
DynamicDesktops.CLEANUP_DELAY = 500;
// Optional (not in niri): the pointer pushed against the left or right edge of the screen focuses the neighbouring
// column, so a mouse-only user can reach windows that are off screen. Done in the script: cursorPosChanged starts a
// timer when the pointer reaches an outer edge and stops it when it leaves; the timer, not the pointer events, makes
// the steps (a resting pointer sends none). The effect is not needed, which keeps it working in the store version.
class EdgeScroll {
    // `step(dx)`: focuses the column on that side, false if there is none; `busy`: a swipe is on or settling
    constructor(step, busy, delay, repeat, inner = false) {
        this.step = step;
        this.busy = busy;
        this.delay = delay;
        this.repeat = repeat;
        this.inner = inner;
        this.side = 0; // -1 left, 1 right, 0: the pointer is not at an edge
        this.signalManager = new SignalManager();
        this.timer = initQmlTimer();
        this.timer?.triggered.connect(() => this.onTimer());
        this.signalManager.connect(Workspace.cursorPosChanged, () => this.onPointerMoved());
    }
    destroy() {
        this.signalManager.destroy();
        try {
            this.timer?.destroy();
        }
        catch (e) {
            // the QML parent is already gone while the script unloads
        }
    }
    onPointerMoved() {
        const side = this.edgeAt(Workspace.cursorPos);
        if (side === this.side) {
            return;
        }
        this.side = side;
        if (this.timer === null) {
            return;
        }
        this.timer.stop();
        if (side !== 0) {
            this.timer.interval = this.delay;
            this.timer.repeat = false;
            this.timer.restart();
        }
    }
    onTimer() {
        const side = this.edgeAt(Workspace.cursorPos);
        if (side === 0 || side !== this.side || this.timer === null) {
            this.side = side;
            return;
        }
        // the next step comes after `repeat` as long as the pointer stays; a refused step (a button held, the overview)
        // is tried again then
        this.timer.interval = this.repeat;
        this.timer.restart();
        if (overviewActive() || this.busy() || !EdgeScroll.focusedOnPointerScreen(Workspace.cursorPos)) {
            return;
        }
        const dx = side;
        queryPointerButtons(buttons => {
            if (buttons === 0 && side === this.side && !overviewActive() && this.edgeAt(Workspace.cursorPos) === side) {
                this.step(dx);
            }
        });
    }
    // -1 / 1 when the pointer is at the left / right edge of an output; unless `inner`, one that no other output continues past
    edgeAt(pos) {
        const areas = Workspace.screens.map(output => Workspace.clientArea(7 /* ClientAreaOption.ScreenArea */, output, currentDesktopOn(output)));
        const contains = (x, y) => areas.some(a => x >= a.x && x < a.x + a.width && y >= a.y && y < a.y + a.height);
        for (const area of areas) {
            if (pos.y < area.y || pos.y >= area.y + area.height) {
                continue;
            }
            if (pos.x >= area.x && pos.x < area.x + EdgeScroll.EDGE_PX && (this.inner || !contains(area.x - 1, pos.y))) {
                return -1;
            }
            const right = area.x + area.width;
            if (pos.x >= right - EdgeScroll.EDGE_PX && pos.x < right && (this.inner || !contains(right, pos.y))) {
                return 1;
            }
        }
        return 0;
    }
    // a tiled window with the focus on the output under the pointer, not full screen (a game)
    static focusedOnPointerScreen(pos) {
        const active = Workspace.activeWindow;
        if (active === null || active.fullScreen || active.minimized) {
            return false;
        }
        const area = Workspace.clientArea(7 /* ClientAreaOption.ScreenArea */, active.output, currentDesktopOn(active.output));
        return pos.x >= area.x && pos.x < area.x + area.width && pos.y >= area.y && pos.y < area.y + area.height;
    }
}
EdgeScroll.EDGE_PX = 2;
// niri's focus-follows-mouse, done by Kiri (KWin is set to click-to-focus); not while a Plasma popup or KRunner is open,
// Plasma's edit mode is on, a Plasma dialog (panel settings, widget explorer) has the focus, or a button is held
class FocusFollowsMouse {
    // `busy`: a swipe is on or settling; `maxScroll` is niri's max-scroll-amount in percent of the screen width;
    // `minVisible`: percent of the window that must be visible for the focus to leave the view where it is (0: always scroll);
    // `modifier`: "Meta", "Alt", "Ctrl" or "Shift" = focus follows the mouse only while that key is held ("off": always)
    constructor(busy, maxScroll, modifier = "off", onEmptyOutput = () => { }, minVisible = 0) {
        this.busy = busy;
        this.maxScroll = maxScroll;
        this.modifier = modifier;
        this.onEmptyOutput = onEmptyOutput;
        this.minVisible = minVisible;
        // where the pointer was at the previous event; the window "left" is looked up with the layout as it is now, like niri
        this.prevPos = null;
        this.signalManager = new SignalManager();
        const pos = Workspace.cursorPos;
        this.prevPos = { x: pos.x, y: pos.y };
        this.signalManager.connect(Workspace.cursorPosChanged, () => this.onPointerMoved());
    }
    destroy() {
        this.signalManager.destroy();
    }
    onPointerMoved() {
        const pos = Workspace.cursorPos;
        const prev = this.prevPos;
        this.prevPos = { x: pos.x, y: pos.y };
        if (overviewActive() || plasmaEditMode() || FocusFollowsMouse.shellHoldsFocus()) {
            return;
        }
        if (recentlyWarped(pos) || FocusFollowsMouse.windowDragged()) {
            return;
        }
        const window = FocusFollowsMouse.topWindowAt(pos);
        if (prev !== null && (window === null || window.dock || window.desktopWindow)) {
            // niri focuses the output the pointer enters, whether there is a window or not
            this.onEmptyOutput(prev);
            return;
        }
        if (window === null || !(window.normalWindow || window.dialog) || Clients.isPhantom(window) || window === Workspace.activeWindow) {
            return;
        }
        if (prev !== null && FocusFollowsMouse.topWindowAt(prev) === window) {
            return;
        }
        if (FocusFollowsMouse.popupOpen() || this.busy() || isOverTabIndicator(pos.x, pos.y)) {
            return;
        }
        if (this.maxScroll < 100 && FocusFollowsMouse.scrollAmount(window) > this.maxScroll) {
            return;
        }
        // niri does nothing while the pointer is grabbed
        const activeAtEvent = Workspace.activeWindow;
        queryPointerButtons((buttons, modifiers) => queryShowingDesktop(showing => {
            // the answer comes later: it must not take away a focus given since the pointer event.
            // The key has to be down while the pointer moves onto the window; holding it later does not refocus the
            // window the pointer already rests on.
            if (!showing && buttons === 0 && !FocusFollowsMouse.windowDragged() && this.modifierHeld(modifiers) && !overviewActive() && window !== Workspace.activeWindow && Workspace.activeWindow === activeAtEvent &&
                FocusFollowsMouse.topWindowAt(Workspace.cursorPos) === window) {
                if (this.minVisible > 0 && FocusFollowsMouse.visiblePercent(window) >= this.minVisible) {
                    KiriFocus.holdView(window);
                }
                activateWindow(window, "focus-follows-mouse");
            }
        }));
    }
    // without the effect the keys are unknown (undefined or -1) and the option acts as if it were off
    modifierHeld(modifiers) {
        const bit = FocusFollowsMouse.MODIFIER_BITS[this.modifier];
        if (bit === undefined || modifiers === undefined || modifiers < 0) {
            return true;
        }
        return (modifiers & bit) !== 0;
    }
    // how much of the window is on its screen, in percent of its width
    static visiblePercent(window) {
        const strip = windowOutputs.get(String(window.internalId));
        const output = Workspace.screens.find(screen => screen.name === strip) ?? window.output;
        const area = Workspace.clientArea(0 /* ClientAreaOption.PlacementArea */, output, currentDesktopOn(output));
        const g = FocusFollowsMouse.shownGeometry(window);
        if (g.width <= 0) {
            return 100;
        }
        const shown = Math.min(g.x + g.width, area.x + area.width) - Math.max(g.x, area.x);
        return 100 * Math.max(0, shown) / g.width;
    }
    static scrollAmount(window) {
        // a column that peeks over the edge of its output may be reported on the next one: its own strip's output counts
        const strip = windowOutputs.get(String(window.internalId));
        const output = Workspace.screens.find(screen => screen.name === strip) ?? window.output;
        const area = Workspace.clientArea(0 /* ClientAreaOption.PlacementArea */, output, currentDesktopOn(output));
        const g = FocusFollowsMouse.shownGeometry(window);
        const left = Math.max(0, area.x - g.x);
        const right = Math.max(0, g.x + g.width - (area.x + area.width));
        return 100 * Math.max(left, right) / area.width;
    }
    // like a niri layer surface with exclusive keyboard focus: hovering does not take the focus from Plasma's dialogs and
    // popups (the panel and the desktop do give it up, like niri's on-demand layers)
    static shellHoldsFocus() {
        const active = Workspace.activeWindow;
        return active !== null && !active.dock && !active.desktopWindow && Clients.isShellUi(active);
    }
    // niri never moves the focus (and so the view) while a window is being dragged, floating ones included; the
    // pointer button may be hidden from the effect during KWin's own move
    static windowDragged() {
        for (const window of Workspace.windows) {
            if (window.move || window.resize) {
                return true;
            }
        }
        return false;
    }
    static popupOpen() {
        for (const window of Workspace.windows) {
            if (!window.minimized && (window.appletPopup || window.resourceClass === "org.kde.krunner")) {
                return true;
            }
        }
        return false;
    }
    static topWindowAt(point) {
        // the cheap geometry test comes first
        const stack = Workspace.stackingOrder;
        // a panel wins wherever it is, like a niri layer surface: a full-screen game can be stacked above it (KWin's active
        // layer) while Kiri shows it elsewhere, and the pointer on the panel (on its way to the hot corner) must not focus it
        for (const window of stack) {
            const g = window.frameGeometry;
            if (window.dock && !window.minimized && !window.hidden && point.x >= g.x && point.x < g.x + g.width && point.y >= g.y && point.y < g.y + g.height) {
                return window;
            }
        }
        for (let i = stack.length - 1; i >= 0; i--) {
            const window = stack[i];
            const g = FocusFollowsMouse.shownGeometry(window);
            if (point.x < g.x || point.x >= g.x + g.width || point.y < g.y || point.y >= g.y + g.height) {
                continue;
            }
            if (!window.minimized && !window.hidden && isOnShownDesktop(window) && FocusFollowsMouse.isInOwnOutput(window, point)) {
                return window;
            }
        }
        return null;
    }
    // where the window is drawn: a parked full-screen X11 window keeps its real geometry at the screen's corner while the
    // effect paints it at its column, so the pointer on the empty desktop there is not on it
    static shownGeometry(window) {
        const g = window.frameGeometry;
        const parked = parkedPositions.get(String(window.internalId));
        return parked === undefined ? g : { x: parked[0], y: parked[1], width: g.width, height: g.height };
    }
    // a column that peeks over the edge of its output lies over the next output, but only its picture is clipped there:
    // the pointer on that output is not on the column
    static isInOwnOutput(window, point) {
        const strip = windowOutputs.get(String(window.internalId));
        if (strip === undefined) {
            return true;
        }
        const output = Workspace.screens.find(screen => screen.name === strip);
        if (output === undefined) {
            return true;
        }
        const area = Workspace.clientArea(7 /* ClientAreaOption.ScreenArea */, output, currentDesktopOn(output));
        return point.x >= area.x && point.x < rectRight(area) && point.y >= area.y && point.y < rectBottom(area);
    }
}
// Qt::KeyboardModifier values
FocusFollowsMouse.MODIFIER_BITS = { Shift: 0x02000000, Ctrl: 0x04000000, Alt: 0x08000000, Meta: 0x10000000 };
var FocusPassing;
(function (FocusPassing) {
    class Passer {
        constructor() {
            this.currentRequest = null;
            this.retries = 0;
            // KWin does not always say that it dropped the focus (a closing full-screen window may leave nothing focused
            // without a signal that comes in time), so while a request is open it is also checked on a timer
            this.retryTimer = new Delayer(Passer.retryMs, () => this.retry());
        }
        request(target) {
            this.currentRequest = new Request(target, Date.now());
            this.retries = 0;
            this.retryTimer.run();
        }
        clear() {
            this.currentRequest = null;
            this.retryTimer.stop();
        }
        retry() {
            if (this.currentRequest === null) {
                return;
            }
            if (Workspace.activeWindow === this.currentRequest.target) {
                this.clear(); // done
                return;
            }
            if (Workspace.activeWindow === null) {
                this.activate();
            }
            // a request that waits for the focus to leave a window (OnUnfocus) is still open
            if (this.currentRequest !== null && ++this.retries < Passer.maxRetries) {
                this.retryTimer.run();
            }
        }
        destroy() {
            this.clear();
            this.retryTimer.destroy();
        }
        // the focus is being passed on (the closed window had it)
        isPassing() {
            return this.currentRequest !== null;
        }
        clearIfDifferent(kwinClient) {
            if (this.currentRequest !== null && this.currentRequest.target !== kwinClient) {
                this.clear();
            }
        }
        activate() {
            if (this.currentRequest === null) {
                return;
            }
            const target = this.currentRequest.target;
            if (this.currentRequest.isExpired() || !Workspace.windows.includes(target) ||
                (target.desktops.length > 0 && !isOnShownDesktop(target))) {
                // a desktop switch also leaves no window focused for a moment; activating the window from the old
                // desktop then would switch straight back to it
                this.clear();
                return;
            }
            KiriFocus.mark(this.currentRequest.target);
            activateWindow(this.currentRequest.target, "focus-passing");
        }
    }
    Passer.retryMs = 50;
    Passer.maxRetries = 4;
    FocusPassing.Passer = Passer;
    class Request {
        constructor(target, time) {
            this.target = target;
            this.time = time;
        }
        isExpired() {
            return Date.now() - this.time > Request.validMs;
        }
    }
    Request.validMs = 200;
})(FocusPassing || (FocusPassing = {}));
// Remembers which window Kiri itself is focusing (a key action, focus passed on when a window closes, a new
// window), so the cursor only follows those focus changes, like niri's warp-mouse-to-focus. Focus that comes from
// the pointer or from an app activating itself (e.g. a chat app raising itself when a file is dropped on it)
// must not move the cursor.
var KiriFocus;
(function (KiriFocus) {
    const validMs = 500;
    let target = null;
    let time = 0;
    let quiet = false;
    // quiet: Kiri's own focus change that does not bring the cursor along (the focus a touchpad swipe leaves on the column
    // it ended at: niri only warps for its actions, not for gestures)
    function mark(kwinClient, isQuiet = false) {
        target = kwinClient;
        time = Date.now();
        quiet = isQuiet;
    }
    KiriFocus.mark = mark;
    function peek(kwinClient) {
        return target === kwinClient && Date.now() - time <= validMs;
    }
    KiriFocus.peek = peek;
    // a pointer focus that must not scroll the view (the window is mostly visible already)
    let keepView = null;
    let keepViewTime = 0;
    function holdView(kwinClient) {
        keepView = kwinClient;
        keepViewTime = Date.now();
    }
    KiriFocus.holdView = holdView;
    function takeHoldView(kwinClient) {
        const result = keepView === kwinClient && Date.now() - keepViewTime <= validMs;
        keepView = null;
        return result;
    }
    KiriFocus.takeHoldView = takeHoldView;
    function take(kwinClient) {
        const result = target === kwinClient && Date.now() - time <= validMs && !quiet;
        if (target === kwinClient) {
            target = null;
        }
        return result;
    }
    KiriFocus.take = take;
})(KiriFocus || (KiriFocus = {}));
class LayoutProfiles {
    constructor(config, build) {
        this.config = config;
        this.build = build;
        this.desktops = new Map();
        this.outputs = [];
        this.cache = new Map();
        this.base = build(config);
        const desktopLayouts = LayoutProfiles.parseObject(config.desktopLayouts);
        for (const name of Object.keys(desktopLayouts)) {
            this.desktops.set(name.toLowerCase(), this.pick(desktopLayouts[name]));
        }
        const outputOverrides = LayoutProfiles.parseObject(config.outputOverrides);
        for (const id of Object.keys(outputOverrides)) {
            const entry = outputOverrides[id];
            if (entry !== null && typeof entry === "object") {
                this.outputs.push({ id: id.toLowerCase(), layout: this.pick(entry.layout) });
            }
        }
    }
    static parseObject(text) {
        if (text.trim() === "") {
            return {};
        }
        try {
            const parsed = JSON.parse(text);
            return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
        }
        catch (error) {
            log("failed to parse a layout override:", error);
            return {};
        }
    }
    // a value of the wrong type (defaultColumnWidth: 0.5, a gap given as text) would break the layout code: it is ignored
    pick(layout) {
        const result = {};
        if (layout !== null && typeof layout === "object") {
            const base = this.config;
            for (const key of Object.keys(layout)) {
                if (LayoutProfiles.KEYS.test(key) && (base[key] === undefined || typeof base[key] === typeof layout[key])) {
                    result[key] = layout[key];
                }
            }
        }
        return result;
    }
    isEmpty() {
        return this.desktops.size === 0 && this.outputs.length === 0;
    }
    getBase() {
        return this.base;
    }
    resolve(desktopName, outputIds) {
        if (this.isEmpty()) {
            return this.base;
        }
        const ids = outputIds.map(id => id.toLowerCase());
        const key = desktopName.toLowerCase() + "|" + ids.join("|");
        const cached = this.cache.get(key);
        if (cached !== undefined) {
            return cached;
        }
        let merged = {};
        for (const output of this.outputs) {
            if (ids.includes(output.id)) {
                merged = Object.assign(merged, output.layout);
                break;
            }
        }
        merged = Object.assign(merged, this.desktops.get(desktopName.toLowerCase()) ?? {});
        let profile = this.base;
        if (Object.keys(merged).length > 0) {
            profile = this.build(Object.assign({}, this.config, merged));
            profile.look = LayoutProfiles.lookOf(merged);
            profile.fullscreenBackdropColor = merged["fullscreenBackdropColor"];
            profile.backgroundColor = merged["backgroundColor"];
        }
        this.cache.set(key, profile);
        return profile;
    }
    hasLooks() {
        const sets = [...this.desktops.values(), ...this.outputs.map(output => output.layout)];
        return sets.some(set => Object.keys(set).some(key => /^(focusRing|border|shadow|tabIndicator(Active|Inactive|Urgent)|fullscreenBackdrop)/.test(key)));
    }
    static lookOf(set) {
        const rule = {};
        const take = (group, prefix, fields) => {
            const out = {};
            for (const field of fields) {
                const value = set[prefix + field.charAt(0).toUpperCase() + field.slice(1)];
                if (value !== undefined) {
                    out[field] = value;
                }
            }
            if (Object.keys(out).length > 0) {
                rule[group] = out;
            }
        };
        const bandFields = ["enabled", "width", "useAccent", "activeColor", "inactiveColor", "urgentColor", "activeGradient", "inactiveGradient", "urgentGradient"];
        for (const band of LayoutProfiles.LOOK_BANDS) {
            take(band, band, bandFields);
        }
        take("shadow", "shadow", ["enabled", "offsetX", "offsetY", "softness", "spread", "drawBehindWindow", "color", "inactiveColor"]);
        take("tabIndicator", "tabIndicator", ["activeColor", "inactiveColor", "urgentColor", "activeGradient", "inactiveGradient", "urgentGradient"]);
        if (set["fullscreenBackdropColor"] !== undefined) {
            rule["fullscreenBackdropColor"] = set["fullscreenBackdropColor"];
        }
        return Object.keys(rule).length === 0 ? null : rule;
    }
    static outputIds(screen, name) {
        const ids = [name];
        const s = screen;
        if (s !== undefined && s !== null && (s.manufacturer || s.model || s.serialNumber)) {
            ids.push([s.manufacturer, s.model, s.serialNumber].map(part => part ? String(part) : "Unknown").join(" "));
        }
        return ids;
    }
}
LayoutProfiles.KEYS = /^(gapsInnerHorizontal|gapsInnerVertical|gapsOuter(Top|Bottom|Left|Right)|presetWidths|presetHeights|defaultColumnWidth|scrolling(Lazy|Centered|Grouped|OnOverflow)|alwaysCenterSingleColumn|maximizeSingleColumn|tabbedColumnsByDefault|tabIndicator(?!Style|Bar|Title).*|focusRing.*|border.*|shadow.*|backgroundColor|fullscreenBackdropColor)$/;
LayoutProfiles.LOOK_BANDS = ["focusRing", "border"];
// the script's side of the compiled effect kiri_overview (niri's overview): sends the layout of every desktop, opens and
// closes it, follows the 4-finger swipe and applies what the user did in it
class Overview {
    constructor(world, clientManager, desktopManager) {
        this.world = world;
        this.clientManager = clientManager;
        this.desktopManager = desktopManager;
        this.open = false;
        this.lastLayout = "";
        this.gesture = null;
        // a shortcut toggled the overview during this swipe: like niri, the rest of it does nothing (by id, so a swipe whose
        // end got lost never blocks the next one)
        this.gestureCut = undefined;
        this.lastGestureValue = -1;
        // where the effect last said its progress is while it ran; a swipe that lands on a settling overview starts there (niri)
        this.polledProgress = null;
        this.openedAt = 0;
        // the window being dragged out of a column: the layout keeps showing it in its place
        this.dragged = null;
    }
    isOpen() {
        return this.open;
    }
    toggle() {
        if (!overviewEffectLoaded()) {
            return false;
        }
        if (this.gesture !== null) {
            this.gestureCut = this.gesture.id;
            this.gesture = null;
        }
        this.lastLayout = this.buildLayout();
        overviewCall("toggle", this.lastLayout);
        this.open = !this.open;
        this.openedAt = Date.now();
        setOverviewPolling(true);
        return true;
    }
    warm() {
        if (!overviewEffectLoaded() || this.open || this.gesture !== null) {
            return;
        }
        overviewCall("warm", this.buildLayout());
    }
    // a window appeared or changed desktop: the effect builds its tile on idle, a moment later, so the next opening has it
    warmSoon() {
        if (overviewEffectLoaded()) {
            overviewWarmPoke();
        }
    }
    close() {
        this.gesture = null;
        this.endDrag();
        if (this.open) {
            overviewCall("close", "");
            this.open = false;
        }
    }
    // one layout for a single output; with several outputs each one gets its own (same desktop order), because
    // every output has its own strip and the effect only fills the view of an output that has a layout of its own
    buildLayout() {
        if (Workspace.screens.length < 2) {
            return JSON.stringify(this.buildOutputLayout(this.desktopManager.getFocusedOutput(), false));
        }
        return JSON.stringify({ screens: Workspace.screens.map(output => this.buildOutputLayout(output, true)) });
    }
    buildOutputLayout(output, onlyThisOutput) {
        const desktops = [];
        const full0 = Workspace.clientArea(4 /* ClientAreaOption.FullScreenArea */, output, currentDesktopOn(output));
        let screen = { x: full0.x, y: full0.y, w: full0.width, h: full0.height };
        let current = 0;
        const activeWindow = Workspace.activeWindow;
        const activeId = activeWindow === null || Clients.isPlasmaUi(activeWindow) ? "" : String(activeWindow.internalId);
        const shown = currentDesktopOn(output);
        Workspace.desktops.forEach((kwinDesktop, index) => {
            if (kwinDesktop === shown) {
                current = index;
            }
            const desktop = this.desktopManager.getDesktopInCurrentActivity(kwinDesktop, output.name);
            if (desktop === undefined) {
                desktops.push({ id: kwinDesktop.id, scroll: 0, gapH: 0, gapV: 0, area: [0, 0, 0, 0], cols: [], floats: [] });
                return;
            }
            const full = desktop.fullScreenArea;
            screen = { x: full.x, y: full.y, w: full.width, h: full.height };
            const area = desktop.tilingArea;
            const scroll = desktop.getScrollX();
            const config = desktop.grid.config;
            const cols = desktop.grid.getColumns().map(column => {
                const x = area.x - scroll + column.getLeft();
                const width = column.getWidth();
                let y = area.y;
                const tabbed = column.isTabbed();
                const shownTab = column.getWindowToFocus();
                const wins = column.getWindows().map(window => {
                    const rect = tabbed ? [x, area.y, width, area.height] : [x, y, width, window.height];
                    y += window.height + config.gapsInnerVertical;
                    if (Clients.isInvisible(window.client.kwinClient)) {
                        return null;
                    }
                    const json = Overview.windowJson(window.client.kwinClient, window.getFilledRect(rect[0], rect[1], rect[2], rect[3]));
                    // in a tabbed column only the shown tab is drawn
                    if (tabbed) {
                        json.top = window === shownTab;
                    }
                    return json;
                }).filter(json => json !== null);
                return { x: x, w: width, tab: tabbed, wins: wins };
            });
            const dragged = this.dragged;
            if (dragged !== null && dragged.desktop === desktop && cols[dragged.col] !== undefined) {
                cols[dragged.col].wins.splice(dragged.index, 0, dragged.win);
            }
            // like Plasma's overview, a floating window hidden from the window switcher (picture-in-picture) is left out
            const floats = this.clientManager.getFloatingOnDesktop(kwinDesktop, onlyThisOutput ? output : undefined).filter(kwinClient => !Clients.isInvisible(kwinClient) && !kwinClient.skipSwitcher && (dragged === null || String(kwinClient.internalId) !== dragged.id)).map(kwinClient => {
                const g = kwinClient.frameGeometry;
                return Overview.windowJson(kwinClient, [g.x, g.y, g.width, g.height]);
            });
            desktops.push({
                id: kwinDesktop.id,
                scroll: scroll,
                gapH: config.gapsInnerHorizontal,
                gapV: config.gapsInnerVertical,
                area: [area.x, area.y, area.width, area.height],
                cols: cols,
                floats: floats,
            });
        });
        return { screen: screen, current: current, active: activeId, desktops: desktops };
    }
    endDrag() {
        if (this.dragged !== null) {
            this.dragged = null;
            this.world.do(clientManager => clientManager.overviewDragEnd());
        }
    }
    static windowJson(kwinClient, rect) {
        return {
            id: String(kwinClient.internalId),
            x: Math.round(rect[0]), y: Math.round(rect[1]), w: Math.round(rect[2]), h: Math.round(rect[3]),
            t: kwinClient.caption,
            c: kwinClient.resourceClass,
        };
    }
    poll(json) {
        let answer;
        try {
            answer = JSON.parse(json);
        }
        catch (error) {
            return;
        }
        if (answer === null || typeof answer !== "object") {
            return;
        }
        let changed = false;
        const events = Array.isArray(answer.events) ? answer.events : [];
        for (const [i, event] of events.entries()) {
            if (isSupersededScroll(event, events[i + 1])) {
                continue;
            }
            changed = this.apply(event) || changed;
        }
        this.polledProgress = answer.run === true && typeof answer.p === "number" ? answer.p : null;
        const wasOpen = this.open;
        if (this.gesture === null) {
            this.open = answer.open;
        }
        if (this.open || changed || answer.run === true) {
            this.sendLayout();
        }
        if (!answer.open && answer.run !== true && answer.p < 0.005 && this.gesture === null && Date.now() - this.openedAt > 400) {
            this.open = false;
            setOverviewPolling(false);
        }
        if (wasOpen && !this.open) {
            this.endDrag();
            this.lastLayout = "";
        }
    }
    sendLayout() {
        const layout = this.buildLayout();
        if (layout !== this.lastLayout) {
            this.lastLayout = layout;
            overviewCall("setLayout", layout);
        }
    }
    // the output an event of the effect is about ("o"); the focused one when it is missing or unknown
    eventOutput(event) {
        if (typeof event.o === "string") {
            const found = Workspace.screens.find(output => output.name === event.o);
            if (found !== undefined) {
                return found;
            }
        }
        return this.desktopManager.getFocusedOutput();
    }
    apply(event) {
        if (event === null || typeof event !== "object") {
            return false;
        }
        const output = this.eventOutput(event);
        switch (event.t) {
            case "activate": {
                const kwinClient = this.clientManager.findClientById(event.w);
                if (kwinClient === undefined) {
                    return false;
                }
                this.world.do(() => {
                    if (kwinClient.desktops.length === 1 && kwinClient.desktops[0] !== currentDesktopOn(output)) {
                        gotoDesktop(kwinClient.desktops[0], "overview-window", output);
                    }
                    activateWindow(kwinClient, "overview");
                });
                return true;
            }
            case "goto": {
                const kwinDesktop = Workspace.desktops[event.i];
                if (kwinDesktop !== undefined && kwinDesktop !== currentDesktopOn(output)) {
                    gotoDesktop(kwinDesktop, "overview-desktop", output);
                }
                return true;
            }
            case "scroll": {
                const kwinDesktop = Workspace.desktops.find(d => d.id === event.d);
                const desktop = kwinDesktop === undefined ? undefined : this.desktopManager.getDesktopInCurrentActivity(kwinDesktop, output.name);
                if (desktop === undefined) {
                    return false;
                }
                this.world.do(() => desktop.setScroll(event.x, false));
                return true;
            }
            case "focuscol": {
                const kwinDesktop = Workspace.desktops.find(d => d.id === event.d);
                const desktop = kwinDesktop === undefined ? undefined : this.desktopManager.getDesktopInCurrentActivity(kwinDesktop, output.name);
                if (kwinDesktop === undefined || desktop === undefined) {
                    return false;
                }
                const grid = desktop.grid;
                const column = grid.getLastFocusedColumn();
                if (column === null) {
                    return false;
                }
                const target = event.dir < 0 ? grid.getLeftColumn(column) : grid.getRightColumn(column);
                if (target === null) {
                    return true;
                }
                this.world.do(() => {
                    if (kwinDesktop === currentDesktopOn(output)) {
                        target.getWindowToFocus().focus();
                    }
                    else {
                        grid.setActiveColumn(target);
                        desktop.scrollToColumn(target, true, column);
                    }
                });
                return true;
            }
            case "dragstart": {
                const kwinClient = this.clientManager.findClientById(event.w);
                const window = kwinClient === undefined ? null : this.clientManager.findTiledWindow(kwinClient);
                if (kwinClient === undefined || window === null) {
                    return false;
                }
                this.endDrag();
                const column = window.column;
                const layout = this.buildOutputLayout(output, Workspace.screens.length > 1);
                const id = String(kwinClient.internalId);
                const col = column.grid.getColumns().indexOf(column);
                // its place among the windows the overview shows (invisible ones are left out, issue 126)
                const index = column.getWindows().filter(w => w === window || !Clients.isInvisible(w.client.kwinClient)).indexOf(window);
                let win;
                for (const d of layout.desktops) {
                    for (const c of d.cols) {
                        win = c.wins.find((w) => w.id === id) ?? win;
                    }
                }
                let started = false;
                this.world.do(clientManager => { started = clientManager.overviewDragStart(kwinClient); });
                if (started && win !== undefined) {
                    this.dragged = { id: id, desktop: column.grid.desktop, col: col, index: index, win: win };
                }
                return started;
            }
            case "dragend": {
                this.endDrag();
                return true;
            }
            case "drop": {
                const kwinClient = this.clientManager.findClientById(event.w);
                const kwinDesktop = Workspace.desktops.find(d => d.id === event.d);
                if (kwinClient === undefined || kwinDesktop === undefined) {
                    return false;
                }
                this.endDrag();
                // the effect holds the dropped window until a layout arrives: send one even when nothing moved
                this.lastLayout = "";
                this.world.do(clientManager => clientManager.overviewDrop(kwinClient, kwinDesktop, event.c, event.i, output.name));
                return true;
            }
            case "dropf": {
                const kwinClient = this.clientManager.findClientById(event.w);
                const kwinDesktop = Workspace.desktops.find(d => d.id === event.d);
                if (kwinClient === undefined || kwinDesktop === undefined) {
                    return false;
                }
                this.lastLayout = "";
                this.world.do(clientManager => clientManager.overviewDropFloating(kwinClient, kwinDesktop, event.x, event.y, output));
                return true;
            }
        }
        return false;
    }
    // niri's overview gesture: 300 units of vertical finger travel per progress; the release velocity decides open or closed
    gestureUpdate(events, id) {
        if (events.length === 0 || (id !== undefined && id === this.gestureCut)) {
            return;
        }
        if (this.gesture === null) {
            if (plasmaEditMode() && !this.open) {
                return;
            }
            const start = this.polledProgress !== null ? Math.max(0, Math.min(1, this.polledProgress)) : (this.open ? 1 : 0);
            this.gesture = { id: id, start: start, pos: 0, history: [] };
            this.lastGestureValue = -1;
            this.lastLayout = this.buildLayout();
            overviewCall("gesture", JSON.stringify({ layout: JSON.parse(this.lastLayout) }));
            this.openedAt = Date.now();
            setOverviewPolling(true);
        }
        const gesture = this.gesture;
        for (const event of events) {
            const delta = -event[1];
            gesture.pos += delta;
            gesture.history.push({ delta: delta, time: event[0] });
            while (gesture.history.length > 1 && event[0] > gesture.history[0].time + Overview.RAW_HISTORY_MS) {
                gesture.history.shift();
            }
        }
        const value = Overview.rubberClamp(gesture.start + gesture.pos / Overview.GESTURE_MOVEMENT);
        if (value !== this.lastGestureValue) {
            this.lastGestureValue = value;
            overviewCall("gesture", JSON.stringify({ p: value }));
        }
    }
    gestureEnd() {
        const gesture = this.gesture;
        if (gesture === null) {
            return;
        }
        this.gesture = null;
        const history = gesture.history;
        let velocity = 0;
        if (history.length > 1 && history[history.length - 1].time > history[0].time) {
            const total = history.reduce((sum, e) => sum + e.delta, 0);
            velocity = total / ((history[history.length - 1].time - history[0].time) / 1000);
        }
        const projected = -velocity / (1000 * Math.log(Overview.RAW_DECELERATION));
        const end = Math.round(Math.max(0, Math.min(1, gesture.start + (gesture.pos + projected) / Overview.GESTURE_MOVEMENT)));
        this.open = end === 1;
        const rubber = Overview.rubberDerivative(gesture.start + gesture.pos / Overview.GESTURE_MOVEMENT);
        overviewCall("gesture", JSON.stringify({ settle: this.open, v: velocity / Overview.GESTURE_MOVEMENT * rubber }));
        this.openedAt = Date.now();
    }
    static band(x) {
        return (1 - 1 / (x * Overview.RUBBER_STIFFNESS / Overview.RUBBER_LIMIT + 1)) * Overview.RUBBER_LIMIT;
    }
    static rubberClamp(x) {
        const clamped = Math.max(0, Math.min(1, x));
        return clamped + (x < clamped ? -1 : 1) * Overview.band(Math.abs(x - clamped));
    }
    static rubberDerivative(x) {
        const clamped = Math.max(0, Math.min(1, x));
        if (clamped === x) {
            return 1;
        }
        const d = Overview.RUBBER_STIFFNESS * Math.abs(x - clamped) + Overview.RUBBER_LIMIT;
        return Overview.RUBBER_STIFFNESS * Overview.RUBBER_LIMIT * Overview.RUBBER_LIMIT / (d * d);
    }
    isGesturing() {
        return this.gesture !== null;
    }
}
Overview.GESTURE_MOVEMENT = 300;
Overview.RAW_DECELERATION = 0.997;
Overview.RAW_HISTORY_MS = 150;
Overview.RUBBER_STIFFNESS = 0.5;
Overview.RUBBER_LIMIT = 0.05;
// a scroll is an absolute offset: when the next event scrolls the same desktop on the same output, only that one counts
// (a drag sends one per pointer move, and each applied one is a full relayout; issue 127)
function isSupersededScroll(event, next) {
    return event?.t === "scroll" && next?.t === "scroll" && next.d === event.d && next.o === event.o;
}
class PinManager {
    constructor() {
        this.pinnedClients = new Set();
    }
    addClient(kwinClient) {
        this.pinnedClients.add(kwinClient);
    }
    removeClient(kwinClient) {
        this.pinnedClients.delete(kwinClient);
    }
    getAvailableSpace(kwinDesktop, screen) {
        const baseLot = new PinManager.Lot(screen.y, rectBottom(screen), screen.x, rectRight(screen));
        let lots = [baseLot];
        for (const client of this.pinnedClients) {
            if (!Clients.isOnVirtualDesktop(client, kwinDesktop) || client.minimized) {
                continue;
            }
            const newLots = [];
            for (const lot of lots) {
                lot.split(newLots, roundQtRect(client.frameGeometry));
            }
            lots = newLots;
        }
        let largestLot = baseLot;
        let largestArea = 0;
        for (const lot of lots) {
            const area = lot.area();
            if (area > largestArea) {
                largestArea = area;
                largestLot = lot;
            }
        }
        return largestLot;
    }
}
(function (PinManager) {
    class Lot {
        constructor(top, bottom, left, right) {
            this.top = top;
            this.bottom = bottom;
            this.left = left;
            this.right = right;
        }
        split(destLots, obstacle) {
            if (!this.contains(obstacle)) {
                // don't split
                destLots.push(this);
                return;
            }
            if (obstacle.y - this.top >= Lot.minHeight) {
                destLots.push(new Lot(this.top, obstacle.y, this.left, this.right));
            }
            if (this.bottom - rectBottom(obstacle) >= Lot.minHeight) {
                destLots.push(new Lot(rectBottom(obstacle), this.bottom, this.left, this.right));
            }
            if (obstacle.x - this.left >= Lot.minWidth) {
                destLots.push(new Lot(this.top, this.bottom, this.left, obstacle.x));
            }
            if (this.right - rectRight(obstacle) >= Lot.minWidth) {
                destLots.push(new Lot(this.top, this.bottom, rectRight(obstacle), this.right));
            }
        }
        contains(obstacle) {
            return rectRight(obstacle) > this.left && obstacle.x < this.right &&
                rectBottom(obstacle) > this.top && obstacle.y < this.bottom;
        }
        area() {
            return (this.bottom - this.top) * (this.right - this.left);
        }
    }
    Lot.minWidth = 200;
    Lot.minHeight = 200;
    PinManager.Lot = Lot;
})(PinManager || (PinManager = {}));
class World {
    constructor(config, keyBindings = null, layout = null) {
        this.keyBindingsReleased = false;
        this.ownsKeyBindings = false;
        this.settingsStartedAt = 0;
        this.gestureDesktop = null;
        this.gestureRawId = undefined;
        this.gestureVisualId = undefined;
        // niri: a focus action (a key, a new window) during a swipe replaces the swipe's view movement; the rest of the swipe
        // does nothing. The window that had the focus when the swipe began, and the swipe that was cut by a change of it.
        this.gestureActiveAtStart = null;
        this.gestureCutId = undefined;
        this.gestureAnimation = null;
        this.arrangeHeld = false;
        // the desktop each output showed at the last change, and the one before it (niri's back-and-forth, per monitor)
        this.shownDesktops = new Map();
        this.previousDesktops = new Map();
        // set once two outputs show different desktops: the per-screen setting is on (a script cannot read the setting)
        this.perScreenSeen = false;
        // do() calls that are running: KWin signals fired inside one run do() again on a half-done state, and the effects are
        // told once the outermost one is done
        this.nesting = 0;
        setCursorWarpConfig(config);
        this.presetStrings = { widths: config.presetWidths, heights: config.presetHeights };
        this.viewAnimationConfig = config;
        this.shortcutKeys = config.shortcutKeys;
        const focusPasser = new FocusPassing.Passer();
        this.focusPasser = focusPasser;
        this.workspaceSignalManager = initWorkspaceSignalHandlers(this, focusPasser);
        try {
            this.layoutProfiles = new LayoutProfiles(config, layoutConfig => World.buildProfile(layoutConfig));
            // niri's floating layer takes the presets relative to the work area
            let floatingPresetWidths = { getOrdered: (size) => [] };
            let floatingPresetHeights = { getOrdered: (size) => [] };
            try {
                floatingPresetWidths = new PresetWidths(config.presetWidths, 0);
                floatingPresetHeights = new PresetWidths(config.presetHeights, 0);
            }
            catch (error) {
                log("failed to parse the floating presets:", error);
            }
            const actionsConfig = {
                floatingPresetWidths: floatingPresetWidths,
                floatingPresetHeights: floatingPresetHeights,
                manualScrollStep: config.manualScrollStep,
                columnWidthStep: config.columnWidthStep,
                windowHeightStep: config.windowHeightStep,
                verticalResizeStep: config.verticalResizeStep,
                clampDesktopIndex: (index) => this.dynamicDesktops.clampIndex(index),
                emptyDesktopNextToCurrent: (below) => this.dynamicDesktops.emptyDesktopNextToCurrent(below),
                releaseNewDesktop: () => this.dynamicDesktops.releaseReserved(),
                columnWidthChanges: SizeChange.parseList(config.columnWidthSet),
                windowHeightChanges: SizeChange.parseList(config.windowHeightSet),
            };
            this.actions = new Actions(actionsConfig);
            if (keyBindings === null) {
                this.keyBindings = new KeyBindings(this, actionsConfig, config.shortcutKeys);
                this.ownsKeyBindings = true;
            }
            else {
                this.keyBindings = keyBindings;
                keyBindings.setActions(this, actionsConfig);
            }
            this.screenResizedDelayer = new Delayer(1000, () => {
                // this delay ensures that docks are taken into account by `Workspace.clientArea`
                for (const desktop of this.desktopManager.getAllDesktops()) {
                    desktop.onLayoutChanged();
                }
                this.update();
            });
            this.gestureSettleDuration = config.gestureSettleDuration;
            this.gestureDesktopSwitch = config.gestureDesktopSwitch;
            this.gestureEndDelayer = new Delayer(40, () => this.gestureRelease());
            this.gestureAnimationTimer = initQmlTimer();
            this.gestureAnimationTimer.interval = 16;
            this.gestureAnimationTimer.repeat = true;
            this.gestureAnimationTimer.triggered.connect(() => this.gestureAnimationStep());
            // KWin has no signal for a change of a client's minimum size: look twice a second
            this.minSizeTimer = initQmlTimer();
            this.minSizeTimer.interval = 500;
            this.minSizeTimer.repeat = true;
            this.minSizeTimer.triggered.connect(() => {
                let changed = this.desktopManager.getCurrentDesktop()?.grid.minHeightsChanged() ?? false;
                // a panel can change the space it reserves without moving (Plasma's "Windows go below" panels do it when
                // edit mode ends), and KWin tells scripts nothing then: compare the work area too
                for (const desktop of this.desktopManager.getAllDesktops()) {
                    if (desktop.isAreaStale()) {
                        desktop.onLayoutChanged();
                        changed = true;
                    }
                }
                if (changed) {
                    this.update();
                }
            });
            this.minSizeTimer.start();
            this.closeRelayoutDelay = config.closeRelayoutDelay;
            this.closeRelayoutDelayer = new Delayer(config.closeRelayoutDelay, () => {
                this.arrangeHeld = false;
                this.update();
            });
            this.pinManager = new PinManager();
            this.desktopManager = new DesktopManager(this.pinManager, this.layoutProfiles, focusPasser, new DesktopFilter(config.tiledDesktops), () => this.getFocusedTileOutput());
            this.clientManager = new ClientManager(config, this, this.desktopManager, this.pinManager);
            this.clientManager.setRememberedColumns(layout?.rememberedColumns ?? {});
            warpFrame.provider = kwinClient => this.clientManager.getWarpFrame(kwinClient);
            this.dynamicDesktops = new DynamicDesktops({
                enabled: config.dynamicDesktops,
                emptyAbove: config.emptyDesktopAboveFirst,
                names: DynamicDesktops.parseNames(config.namedDesktops),
            }, desktop => this.clientManager.isDesktopOccupied(desktop), layout?.namedDesktops ?? [], (oldDesktop, newDesktop) => {
                for (const [name, desktop] of this.previousDesktops) {
                    if (desktop === oldDesktop) {
                        this.previousDesktops.set(name, newDesktop);
                    }
                }
            });
            this.desktopAutoBackAndForth = config.desktopAutoBackAndForth;
            this.desktopBindNames = DynamicDesktops.parseNames(config.desktopBindNames);
            if (layout?.previousDesktop !== undefined) {
                const previous = Workspace.desktops.find(desktop => desktop.id === layout.previousDesktop);
                if (previous !== undefined) {
                    for (const output of Workspace.screens) {
                        this.previousDesktops.set(output.name, previous);
                    }
                }
            }
            this.overview = new Overview(this, this.clientManager, this.desktopManager);
            if (layout !== null) {
                this.clientManager.prepareRestore(layout.floating, layout.manual, layout.floatingFrames);
            }
            ClientState.Tiled.savedOwnFrames = new Map((layout?.ownFrames ?? []).map(saved => [saved.id, saved]));
            this.addExistingClients(layout);
            ClientState.Tiled.savedOwnFrames = new Map();
            if (layout !== null) {
                this.restoreLayout(layout, config);
            }
            // the focused window keeps the focus (KWin does not say it again)
            const active = Workspace.activeWindow;
            if (active !== null && this.clientManager.hasClient(active)) {
                this.clientManager.onClientFocused(active);
            }
            if (layout !== null) {
                this.restoreViews(layout);
            }
            this.rememberShownDesktops();
            this.update();
            this.clientManager.armStartupTimer();
        }
        catch (error) {
            // the signal handlers and timers of a half-built world must not outlive it (the caller may build another)
            this.abortConstruction();
            throw error;
        }
    }
    static buildProfile(config) {
        let presetWidths = {
            cycle: (column, forwards) => { },
            getWidths: (minWidth, maxWidth, tilingAreaWidth) => [],
        };
        try {
            presetWidths = new PresetWidths(config.presetWidths, config.gapsInnerHorizontal);
        }
        catch (error) {
            notificationInvalidPresetWidths.sendEvent();
            log("failed to parse presetWidths:", error);
        }
        let presetHeights = {
            getOrdered: (tilingAreaHeight) => [],
        };
        try {
            presetHeights = new PresetWidths(config.presetHeights, config.gapsInnerVertical);
        }
        catch (error) {
            log("failed to parse presetHeights:", error);
        }
        let defaultColumnWidth = null;
        if (config.defaultColumnWidth.trim() !== "") {
            try {
                defaultColumnWidth = PresetWidths.parseWidth(config.defaultColumnWidth, config.gapsInnerHorizontal);
            }
            catch (error) {
                log("invalid defaultColumnWidth:", config.defaultColumnWidth, error);
            }
        }
        const tabs = resolveTabIndicator(config);
        const layout = {
            gapsInnerHorizontal: config.gapsInnerHorizontal,
            gapsInnerVertical: config.gapsInnerVertical,
            offScreenOpacity: config.offScreenOpacity / 100.0,
            tabbedColumnsByDefault: config.tabbedColumnsByDefault,
            tabIndicatorEnabled: config.tabIndicatorEnabled,
            tabIndicatorWidth: tabs.tabIndicatorWidth,
            tabIndicatorGap: tabs.tabIndicatorGap,
            tabIndicatorLength: tabs.tabIndicatorLength,
            tabIndicatorPosition: tabs.tabIndicatorPosition,
            tabIndicatorHideWhenSingleTab: config.tabIndicatorHideWhenSingleTab,
            tabIndicatorPlaceWithinColumn: tabs.tabIndicatorPlaceWithinColumn,
            tabIndicatorGapsBetweenTabs: tabs.tabIndicatorGapsBetweenTabs,
            resizeNeighborColumn: config.resizeNeighborColumn,
            reMaximize: config.reMaximize,
            tileMaximized: config.tileMaximized,
            tileFullScreen: config.tileFullScreen,
            hideTitlebars: config.hideTitlebars,
            skipSwitcher: config.skipSwitcher,
            tiledKeepBelow: config.tiledKeepBelow,
            maximizedKeepAbove: config.floatingKeepAbove,
            untileOnDrag: config.untileOnDrag,
        };
        return {
            desktop: {
                marginTop: config.gapsOuterTop,
                marginBottom: config.gapsOuterBottom,
                marginLeft: config.gapsOuterLeft,
                marginRight: config.gapsOuterRight,
                scroller: World.createScroller(config),
                clamper: (config.scrollingLazy || config.scrollingOnOverflow) ? new EdgeClamper(config.centerGridWhenFits) : new CenterClamper(),
                alwaysCenterSingleColumn: config.alwaysCenterSingleColumn,
                maximizeSingleColumn: config.maximizeSingleColumn,
                gestureScroll: config.gestureScroll,
                gestureScrollInvert: config.gestureScrollInvert,
                gestureScrollStep: config.gestureScrollStep,
            },
            layout: layout,
            presetWidths: presetWidths,
            presetHeights: presetHeights,
            columnResizer: config.scrollingCentered ? new RawResizer(presetWidths) : new ContextualResizer(presetWidths),
            defaultColumnWidth: defaultColumnWidth,
            look: null,
            fullscreenBackdropColor: undefined,
            backgroundColor: undefined,
        };
    }
    static createScroller(config) {
        if (config.scrollingOnOverflow) {
            return new OnOverflowScroller();
        }
        else if (config.scrollingLazy) {
            return new LazyScroller();
        }
        else if (config.scrollingCentered) {
            return new CenteredScroller();
        }
        else if (config.scrollingGrouped) {
            return new GroupedScroller();
        }
        else {
            log("No scrolling mode selected, using default");
            return new LazyScroller();
        }
    }
    addExistingClients(layout) {
        let kwinClients = Workspace.windows;
        if (layout !== null) {
            const order = new Map();
            for (const column of layout.columns) {
                for (const window of column.windows) {
                    order.set(window.id, order.size);
                }
            }
            kwinClients = kwinClients.slice().sort((a, b) => (order.get(String(a.internalId)) ?? Infinity) - (order.get(String(b.internalId)) ?? Infinity));
        }
        const outputs = new Map();
        if (layout !== null) {
            for (const column of layout.columns) {
                for (const window of column.windows) {
                    if (column.output !== undefined) {
                        outputs.set(window.id, column.output);
                    }
                }
            }
        }
        for (const kwinClient of kwinClients) {
            this.clientManager.addClient(kwinClient, true, outputs.get(String(kwinClient.internalId)));
        }
    }
    // the state that is not in the windows themselves, to rebuild the world after a reload
    captureLayout(at = Date.now()) {
        const columns = [];
        const views = [];
        for (const [key, desktop] of this.desktopManager.getKeyedDesktops()) {
            for (const column of desktop.grid.getColumns()) {
                columns.push({
                    windows: column.getWindows().map(window => ({
                        id: String(window.client.kwinClient.internalId),
                        fullScreen: window.client.kwinClient.fullScreen,
                        windowedFullScreen: window.client.windowedFullScreen,
                        maximizedMode: window.client.getMaximizedMode() ?? 0 /* MaximizedMode.Unmaximized */,
                        fixedHeight: window.fixedHeight,
                        presetHeightIndex: window.presetHeightIndex,
                        heightWeight: window.heightWeight,
                    })),
                    heightRatios: column.getHeightRatios(),
                    tabbed: column.isTabbed(),
                    output: desktop.outputName,
                    width: column.captureWidth(),
                });
            }
            const focused = desktop.grid.getLastFocusedWindow();
            views.push({
                desktop: key,
                scrollX: desktop.getScrollX(),
                focused: focused === null ? null : String(focused.client.kwinClient.internalId),
            });
        }
        const floating = this.clientManager.captureFloating();
        // where tiled windows were before Kiri tiled them, and where the tile is now: the next run tells a window that
        // has not yet moved back (a fast switch) from one the user moved
        const ownFrames = [];
        for (const [, desktop] of this.desktopManager.getKeyedDesktops()) {
            for (const column of desktop.grid.getColumns()) {
                for (const window of column.getWindows()) {
                    const id = String(window.client.kwinClient.internalId);
                    const own = ClientState.Tiled.ownFrames.get(id);
                    if (own !== undefined) {
                        const tile = roundQtRect(window.client.kwinClient.frameGeometry);
                        ownFrames.push({ id, own: [own.x, own.y, own.width, own.height], tile: [tile.x, tile.y, tile.width, tile.height], at });
                    }
                }
            }
        }
        const previousDesktop = this.getPreviousDesktop(this.getFocusedOutput());
        return {
            presetWidths: this.presetStrings.widths, presetHeights: this.presetStrings.heights,
            columns, views, floating: floating.floating, manual: floating.manual, floatingFrames: floating.floatingFrames, ownFrames,
            namedDesktops: this.dynamicDesktops.captureNamed(),
            previousDesktop: previousDesktop !== null && Workspace.desktops.includes(previousDesktop) ? previousDesktop.id : undefined,
            rememberedColumns: this.clientManager.captureRememberedColumns(),
        };
    }
    restoreLayout(layout, config) {
        const byId = new Map();
        for (const kwinClient of Workspace.windows) {
            byId.set(String(kwinClient.internalId), kwinClient);
        }
        const lastColumns = new Map();
        for (const savedColumn of layout.columns) {
            const windows = [];
            const savedWindows = [];
            for (const saved of savedColumn.windows) {
                const kwinClient = byId.get(saved.id);
                const window = kwinClient === undefined ? null : this.clientManager.findTiledWindow(kwinClient);
                if (window === null || window.client.kwinClient !== kwinClient) {
                    continue;
                }
                windows.push(window);
                savedWindows.push(saved);
                if (saved.fullScreen) {
                    window.client.windowedFullScreen = saved.windowedFullScreen === true;
                    window.client.setFullScreen(true);
                    if (window.client.windowedFullScreen) {
                        window.onFullScreenChanged(true);
                    }
                }
                else if (saved.maximizedMode !== 0 /* MaximizedMode.Unmaximized */) {
                    window.client.setMaximize(saved.maximizedMode === 2 /* MaximizedMode.Horizontally */ || saved.maximizedMode === 3 /* MaximizedMode.Maximized */, saved.maximizedMode === 1 /* MaximizedMode.Vertically */ || saved.maximizedMode === 3 /* MaximizedMode.Maximized */);
                }
            }
            if (windows.length === 0) {
                continue;
            }
            const column = windows[0].column;
            for (const window of windows) {
                if (window.column !== column && window.column.grid === column.grid) {
                    window.moveToColumn(column, true, 0 /* FocusPassing.Type.None */);
                }
            }
            const grid = column.grid;
            grid.moveColumn(column, lastColumns.get(grid) ?? null);
            lastColumns.set(grid, column);
            if (column.getWindowCount() === savedColumn.heightRatios.length) {
                column.setHeightRatios(savedColumn.heightRatios);
            }
            if (column.getWindowCount() === savedWindows.length) {
                savedWindows.forEach((saved, i) => {
                    if (saved.fixedHeight !== undefined) {
                        windows[i].heightWeight = saved.heightWeight ?? 1;
                        windows[i].fixedHeight = saved.fixedHeight ?? null;
                        windows[i].presetHeightIndex = saved.presetHeightIndex ?? null;
                    }
                });
                column.resizeWindows();
            }
            column.setTabbed(savedColumn.tabbed);
            // niri's Column::update_config: proportional widths are resolved again against the new area and gaps, fixed
            // ones stay; the preset index goes when the preset widths changed, preset heights become automatic
            if (savedColumn.width !== undefined) {
                column.restoreWidth(savedColumn.width, layout.presetWidths === undefined || layout.presetWidths === config.presetWidths);
            }
            if (layout.presetHeights !== undefined && layout.presetHeights !== config.presetHeights) {
                column.convertHeightsToAutoForConfig();
            }
        }
    }
    restoreViews(layout) {
        const byId = new Map();
        for (const kwinClient of Workspace.windows) {
            byId.set(String(kwinClient.internalId), kwinClient);
        }
        for (const view of layout.views) {
            const desktop = this.desktopManager.getDesktopByKey(view.desktop);
            if (desktop === undefined) {
                continue;
            }
            const kwinClient = view.focused === null ? undefined : byId.get(view.focused);
            const window = kwinClient === undefined ? null : this.clientManager.findTiledWindow(kwinClient);
            const active = Workspace.activeWindow === null ? null : this.clientManager.findTiledWindow(Workspace.activeWindow);
            if (window !== null && window.column.grid === desktop.grid && (active === null || active.column.grid !== desktop.grid)) {
                window.column.onWindowFocused(window);
            }
            desktop.setScroll(view.scrollX, true);
            // the focused window may be a tiled one that was not in the saved layout: keep it in view
            const focusedColumn = desktop.grid.getLastFocusedColumn();
            if (focusedColumn !== null && focusedColumn.getWidth() <= desktop.tilingArea.width && !Range.contains(desktop.getCurrentVisibleRange(), focusedColumn)) {
                desktop.fitColumnInView(focusedColumn);
            }
        }
    }
    getFocusedTileOutput() {
        const active = Workspace.activeWindow;
        if (active === null || this.clientManager === undefined) {
            return null;
        }
        const window = this.clientManager.findTiledWindow(active);
        if (window !== null) {
            return window.column.grid.desktop.outputName;
        }
        // a floating window is on the output it is on
        return this.clientManager.isFloating(active) && active.output ? active.output.name : null;
    }
    onWindowRemoved(kwinClient) {
        this.dynamicDesktops.onWindowRemoved(kwinClient);
    }
    update() {
        const focusedOutput = this.getFocusedTileOutput();
        if (focusedOutput !== null) {
            // a column moved to another output with the focus keeps the activation: no focus event says where it is now
            this.desktopManager.rememberFocusedOutput(focusedOutput);
        }
        this.dynamicDesktops.update();
        if (this.clientManager.hasDynamicRules() || this.layoutProfiles.hasLooks()) {
            // is-focused, is-active, is-floating ... may have changed; a window may be on another desktop or output with
            // another look
            this.clientManager.refreshRules();
        }
        this.updateOutputBackgrounds();
        if (this.arrangeHeld) {
            this.flushChannels();
            return;
        }
        const currentDesktop = this.desktopManager.getCurrentDesktop();
        if (currentDesktop !== undefined) {
            currentDesktop.arrange();
        }
        // like niri, every desktop stays laid out
        for (const desktop of this.desktopManager.getAllDesktops()) {
            // a desktop KWin removed but has not said so yet is dead: it goes when KWin's desktop list changes
            if (desktop !== currentDesktop && Workspace.desktops.includes(desktop.kwinDesktop)) {
                desktop.arrange();
            }
        }
        flushCursorWarp();
        this.flushChannels();
        // the overview shows the change on the frame it happens, not after its next poll
        if (overviewActive()) {
            try {
                this.overview.sendLayout();
            }
            catch (error) {
                // a desktop KWin is removing: the next poll sends the layout
            }
        }
    }
    flushChannels() {
        if (this.nesting === 0) {
            flushEffectChannels();
        }
    }
    // niri's layout.background-color of every output, with the layout {} of the desktop on it merged over
    updateOutputBackgrounds() {
        if (this.layoutProfiles.isEmpty()) {
            return;
        }
        const colors = {};
        for (const output of Workspace.screens) {
            const desktop = this.desktopManager.getDesktopInCurrentActivity(currentDesktopOn(output), output.name);
            const color = desktop?.profile.backgroundColor;
            if (color !== undefined) {
                colors[output.name] = color;
            }
        }
        setOutputBackgrounds(colors);
    }
    // niri's double resize-click on an edge: the column width toggles (left, right) or the window height resets (top,
    // bottom)
    doResizeEdgeDoubleClick(window, horizontal, vertical) {
        this.do((clientManager, desktopManager) => {
            window.client.focus();
            const column = window.column;
            const grid = column.grid;
            if (horizontal) {
                this.actions.columnWidthMaximize(clientManager, desktopManager, window, column, grid);
            }
            if (vertical) {
                this.actions.windowHeightReset(clientManager, desktopManager, window, column, grid);
            }
        });
    }
    do(f) {
        this.nesting++;
        try {
            f(this.clientManager, this.desktopManager);
        }
        finally {
            this.nesting--;
        }
        this.update();
    }
    doIfTiled(kwinClient, f) {
        const window = this.clientManager.findTiledWindow(kwinClient);
        if (window === null) {
            return;
        }
        const column = window.column;
        const grid = column.grid;
        this.nesting++;
        try {
            f(this.clientManager, this.desktopManager, window, column, grid);
        }
        finally {
            this.nesting--;
        }
        this.update();
    }
    doIfTiledFocused(f) {
        if (Workspace.activeWindow === null || Workspace.activeWindow.desktopWindow) {
            // niri always has a focused window: the actions work on the one that had it last
            const window = this.getCurrentGridWindowToFocus();
            if (window === null) {
                return;
            }
            window.focus();
        }
        const active = Workspace.activeWindow;
        if (active !== null) {
            this.doIfTiled(active, f);
        }
    }
    getCurrentGridWindowToFocus() {
        let window = null;
        this.do((clientManager, desktopManager) => {
            window = desktopManager.getCurrentDesktop()?.grid.getLastFocusedWindow() ?? null;
        });
        return window;
    }
    // niri's two layers: with a floating window focused the focus keys act on the floating layer only
    doFocusLayered(f, floating) {
        const active = Workspace.activeWindow;
        if (active !== null && this.clientManager.isUserFloating(active) && !active.fullScreen) {
            this.do(clientManager => floating(clientManager, active));
            return;
        }
        this.doIfTiledFocusedOrEnterGrid(f);
    }
    // the edge-scroll option: focus the column beside the tiled active window; false when there is none that way
    edgeScrollStep(dx) {
        const active = Workspace.activeWindow;
        if (active === null || this.clientManager.findTiledWindow(active) === null) {
            return false;
        }
        const before = Workspace.activeWindow;
        this.doIfTiled(active, dx < 0 ? this.actions.focusLeft : this.actions.focusRight);
        return Workspace.activeWindow !== before;
    }
    doFocusInDirection(f, dx, dy) {
        this.doFocusLayered(f, (cm, active) => cm.focusFloatingDirectional(active, dx, dy));
    }
    // like `doIfTiledFocused`, but the focus moves into the grid when no tiled window has it
    // (`desktopStep`: on an empty desktop switch that many desktops instead)
    doIfTiledFocusedOrEnterGrid(f, desktopStep) {
        const active = Workspace.activeWindow;
        if (active === null || this.clientManager.findTiledWindow(active) === null) {
            this.do((clientManager, desktopManager) => {
                const desktop = desktopManager.getCurrentDesktop();
                const window = desktop === undefined ? null : desktop.grid.getLastFocusedWindow();
                if (window !== null) {
                    window.focus();
                }
                else if (desktopStep !== undefined) {
                    // an empty desktop: nothing to enter, so switch desktop, as niri's focus-window-or-workspace does
                    Actions.switchDesktop(desktopStep, desktopManager);
                }
            });
            return;
        }
        this.doIfTiled(active, f);
    }
    // runs `f` for a tiled focused window, `floating` for a floating one
    doIfTiledFocusedOrFloating(f, floating) {
        const active = Workspace.activeWindow;
        if (active !== null && this.clientManager.isUserFloating(active)) {
            this.do((clientManager, desktopManager) => floating(clientManager, active, desktopManager));
            return;
        }
        this.doIfTiledFocused(f);
    }
    // runs `f` for a tiled focused window; a floating one moves by (dx, dy)
    doIfTiledFocusedOrMoveFloating(f, dx, dy) {
        const active = Workspace.activeWindow;
        if (active !== null && this.clientManager.moveFloatingClient(active, dx, dy)) {
            return;
        }
        this.doIfTiledFocused(f);
    }
    holdArrangeForClose() {
        if (this.closeRelayoutDelay === 0) {
            return;
        }
        this.arrangeHeld = true;
        this.closeRelayoutDelayer.run();
    }
    holdArrange() {
        this.arrangeHeld = true;
    }
    releaseArrangeHold() {
        this.arrangeHeld = false;
    }
    isScrollBusy() {
        if (this.gestureAnimation !== null) {
            return true;
        }
        const desktop = this.getGestureDesktop();
        return desktop !== undefined && desktop.isGestureScrolling();
    }
    getGestureDesktop() {
        return this.gestureDesktop !== null ? this.gestureDesktop : this.getDesktopUnderPointer();
    }
    // niri's touchpad gestures act on the output under the pointer, whichever output has the focus, and work with that
    // output's width
    getOutputUnderPointer() {
        return World.outputAt(Workspace.cursorPos);
    }
    static outputAt(cursor) {
        return Workspace.screens.find(screen => {
            const geometry = Workspace.clientArea(7 /* ClientAreaOption.ScreenArea */, screen, currentDesktopOn(screen));
            return cursor.x >= geometry.x && cursor.x < geometry.x + geometry.width && cursor.y >= geometry.y && cursor.y < geometry.y + geometry.height;
        });
    }
    getDesktopUnderPointer() {
        const output = this.getOutputUnderPointer();
        if (output === undefined) {
            return this.desktopManager.getCurrentDesktop();
        }
        return this.desktopManager.getDesktopInCurrentActivity(currentDesktopOn(output), output.name) ?? this.desktopManager.getCurrentDesktop();
    }
    endGestureOnOtherDesktop() {
        if (this.gestureDesktop !== null && this.gestureAnimation !== null && this.gestureDesktop !== this.getDesktopUnderPointer()) {
            const desktop = this.gestureDesktop;
            const animation = this.gestureAnimation;
            this.stopGestureAnimation();
            this.do(() => desktop.setScroll(animation.to, animation.spring !== null));
            this.gestureAnimationDone();
        }
    }
    gestureScroll(amount) {
        this.gestureEndDelayer.stop();
        this.endGestureOnOtherDesktop();
        this.stopGestureAnimation();
        this.do((clientManager, desktopManager) => {
            const currentDesktop = this.getGestureDesktop();
            if (currentDesktop !== undefined) {
                this.gestureDesktop = currentDesktop;
                currentDesktop.gestureScroll(amount, Date.now());
            }
        });
    }
    // raw swipe from kiri_swipe: the uncapped finger travel of a 3-finger horizontal swipe
    gestureRaw(json) {
        let swipe;
        try {
            swipe = JSON.parse(json);
        }
        catch (error) {
            return;
        }
        // a: what the gesture's bind does (s view scroll, o overview, "" none of the polled ones); old effects send none
        const action = swipe.a !== undefined ? swipe.a : (swipe.f === 4 ? "o" : "s");
        if (action === "") {
            return;
        }
        if (action === "w") {
            if (this.overview.isOpen()) {
                return; // the overview carries its own tiles
            }
            // the window drag: [ms, dx, dy] in pixels, the end carries c (the touchpad cancelled it)
            this.do((clientManager) => {
                for (const event of swipe.ev) {
                    if (event.length >= 3 && (event[1] !== 0 || event[2] !== 0)) {
                        clientManager.gestureDragUpdate(swipe.id ?? 0, event[1], event[2]);
                    }
                }
                if (swipe.end) {
                    clientManager.gestureDragFinish(swipe.c === true);
                    clientManager.gestureDragEnded();
                }
            });
            return;
        }
        if (action === "o") {
            if (overviewEffectLoaded()) {
                if (swipe.phase === "v") {
                    this.overview.gestureUpdate(swipe.ev, swipe.id);
                }
                if (swipe.end) {
                    this.overview.gestureEnd();
                }
            }
            return;
        }
        if (swipe.phase === "h" && swipe.ev.length > 0 && swipe.id !== undefined && swipe.id === this.gestureCutId) {
            // the focus moved during this swipe (below): it has no say over the view any more
        }
        else if (swipe.phase === "h" && swipe.ev.length > 0) {
            this.gestureEndDelayer.stop();
            this.endGestureOnOtherDesktop();
            if (swipe.id !== this.gestureRawId) {
                // a swipe never continues the position or velocity of the one before it
                this.gestureRawId = swipe.id;
                this.cutGestureSettle();
                this.gestureCutId = undefined;
                this.gestureActiveAtStart = Workspace.activeWindow;
            }
            else if (this.focusMovedDuringGesture()) {
                this.cutGestureByFocus(swipe.id);
                return;
            }
            this.stopGestureAnimation();
            this.do((clientManager, desktopManager) => {
                const currentDesktop = this.getGestureDesktop();
                if (currentDesktop !== undefined) {
                    this.gestureDesktop = currentDesktop;
                    for (const event of swipe.ev) {
                        currentDesktop.gestureRawUpdate(event[1], event[0], swipe.d0 === undefined ? 0 : swipe.d0, swipe.ptr === true);
                    }
                    if (this.gestureVisualId !== swipe.id && currentDesktop.isRawGesture()) {
                        this.gestureVisualId = swipe.id;
                        swipeCall("begin", Object.assign({ id: swipe.id }, currentDesktop.getRawVisual()));
                    }
                }
            });
        }
        if (swipe.end) {
            this.gestureEndDelayer.stop();
            this.gestureRelease();
        }
    }
    // the focus is on another tiled window of the desktop the swipe scrolls than when the swipe began: a key action or a
    // window that opened and took the focus (the view has been scrolled to it already). Not another desktop (that swipe ends
    // where it began) and not a window outside the strip.
    focusMovedDuringGesture() {
        const desktop = this.gestureDesktop;
        const active = Workspace.activeWindow;
        if (desktop === null || active === null || active === this.gestureActiveAtStart || !desktop.isRawGesture()) {
            return false;
        }
        const window = this.clientManager.findTiledWindow(active);
        return window !== null && window.column.grid.desktop === desktop;
    }
    cutGestureByFocus(id) {
        const desktop = this.gestureDesktop;
        this.gestureCutId = id;
        this.gestureDesktop = null;
        if (desktop !== null) {
            desktop.gestureAbortRaw();
        }
        if (this.gestureVisualId === id && swipeVisualActive()) {
            swipeCall("cancel", { id: id });
        }
    }
    // the effect that delivers raw swipes went away (unloaded, a mode switch, KWin restarted it) while fingers were on
    // the touchpad: its end never comes, so the view would stay where the fingers left it, between two columns
    gestureRawLost() {
        this.gestureEndDelayer.stop();
        this.gestureRelease();
        this.overview.gestureEnd();
        // a window carried by a drag swipe stays where the fingers left it
        this.do((clientManager) => {
            clientManager.gestureDragFinish(true);
            clientManager.gestureDragEnded();
        });
    }
    // a new swipe starts on the view where it is now, as niri's does
    cutGestureSettle() {
        const desktop = this.gestureDesktop;
        if (desktop === null || !desktop.isGestureScrolling()) {
            return;
        }
        const x = desktop.getScrollX();
        this.stopGestureAnimation();
        this.gestureAnimationDone();
        this.do(() => desktop.setScroll(x, true));
    }
    startPointerViewScroll() {
        if (typeof qmlBase !== "undefined") {
            qmlBase.startSwipePoll();
        }
    }
    gestureHintPreview(kind) {
        this.do((clientManager) => clientManager.gestureHintPreview(kind));
    }
    // niri's click on an output with no window under the pointer (a panel and the desktop are no window) focuses that
    // output, and so does focus-follows-mouse when the pointer enters it. Moving the pointer there alone does not: the
    // keys and the new windows stay on the focused output, not on KWin's active one (which follows the pointer).
    // `from`: where the pointer was, for focus-follows-mouse (it acts only when the output changes).
    focusOutputAtPointer(from = null) {
        if (overviewActive() || plasmaEditMode()) {
            return;
        }
        const pos = Workspace.cursorPos;
        const output = World.outputAt(pos);
        if (output === undefined || (from !== null && World.outputAt(from) === output)) {
            return;
        }
        const top = FocusFollowsMouse.topWindowAt(pos);
        this.do((clientManager, desktopManager) => {
            if (top !== null && !top.dock && !top.desktopWindow && (top.normalWindow || top.dialog)) {
                // a click on a window: it takes the focus (or has it already, and the focused output is its own)
                if (from === null && top === Workspace.activeWindow) {
                    desktopManager.setForcedOutput(null);
                }
                return;
            }
            if (desktopManager.getFocusedOutput().name === output.name) {
                return;
            }
            // the output's own focused window gets the focus (niri: the focused monitor's active window), the pointer stays
            const window = desktopManager.getDesktopInCurrentActivity(currentDesktopOn(output), output.name)?.grid.getLastFocusedWindow() ?? null;
            const target = window !== null ? window.client.kwinClient : clientManager.getTopFloatingOnOutput(output);
            if (target !== null) {
                activateWindow(target, "focus-output-at-pointer");
            }
            else {
                desktopManager.setForcedOutput(output.name);
            }
        });
    }
    toggleDragFloating() {
        this.do((clientManager, desktopManager) => clientManager.toggleDragFloating());
    }
    toggleOverview() {
        // an open overview can still be closed
        if (plasmaEditMode() && !this.overview.isOpen()) {
            return;
        }
        if (!this.overview.toggle()) {
            kglobalaccel.call("/component/kwin", "org.kde.kglobalaccel.Component", "invokeShortcut", ["s"], ["Overview"], () => { });
        }
    }
    // the settings-toggle shortcut: closes Kiri's settings window when there is one, otherwise starts it. While a
    // started one has not shown its window yet, more presses do nothing, so a quick double press opens only one.
    toggleSettings() {
        const open = Workspace.windows.filter(window => Clients.isKiriSettings(window));
        if (open.length === 0) {
            if (this.settingsStartedAt !== 0 && Date.now() - this.settingsStartedAt < World.settingsStartTimeout) {
                return;
            }
            this.settingsStartedAt = Date.now();
            openSettingsWindow();
            return;
        }
        this.settingsStartedAt = 0;
        for (const window of open) {
            window.closeWindow();
        }
    }
    // a settings window showed up: the next press of the settings shortcut may start one again once it is gone
    onSettingsWindowAdded() {
        this.settingsStartedAt = 0;
    }
    toggleHotkeyOverlay() {
        toggleHotkeyOverlay();
    }
    openOverview() {
        if (!this.overview.isOpen()) {
            this.toggleOverview();
        }
    }
    closeOverview() {
        if (this.overview.isOpen()) {
            this.toggleOverview();
        }
    }
    reapplyOpacities() {
        this.clientManager.reapplyOpacities();
    }
    overviewWarmSoon() {
        this.overview.warmSoon();
    }
    overviewWarm() {
        this.overview.warm();
    }
    overviewPoll(json) {
        this.overview.poll(json);
    }
    gestureScrollFinish(delayed) {
        if (delayed) {
            this.gestureEndDelayer.run();
        }
        else {
            this.gestureEndDelayer.stop();
            this.gestureRelease();
        }
    }
    gestureRelease() {
        const desktop = this.getGestureDesktop();
        if (desktop === undefined || !desktop.isGestureScrolling()) {
            this.gestureDesktop = null;
            return;
        }
        let accidental = false;
        this.do(() => { accidental = desktop.gestureScrollAbortIfAccidental(); });
        if (accidental) {
            this.gestureDesktop = null;
            return;
        }
        const raw = desktop.isRawGesture() ? desktop.getRawRelease() : null;
        const from = desktop.getScrollX();
        const to = raw !== null ? raw.to : desktop.getGestureSettleTarget(Date.now());
        const visual = raw !== null && swipeVisualActive();
        if ((raw === null && from === to) || this.gestureSettleDuration === 0) {
            this.do((clientManager, desktopManager) => {
                desktop.setScroll(to, raw !== null);
            });
            if (visual) {
                swipeCall("cancel", { id: this.gestureRawId });
            }
            this.gestureAnimationDone();
            return;
        }
        if (visual && raw !== null) {
            swipeCall("release", { id: this.gestureRawId, from: from, to: to, v: raw.velocity });
            this.do(() => desktop.setScroll(to, true));
            // niri moves the focus when the fingers are lifted
            this.gestureFocusTarget(desktop);
        }
        this.gestureAnimation = { from: from, to: to, start: Date.now(), spring: raw !== null ? niriViewAnimation(this.viewAnimationConfig, from, to, raw.velocity) : null, visual: visual };
        this.gestureAnimationTimer.start();
    }
    gestureAnimationStep() {
        const animation = this.gestureAnimation;
        const desktop = this.getGestureDesktop();
        if (animation === null || desktop === undefined) {
            this.stopGestureAnimation();
            return;
        }
        const spring = animation.spring;
        const t = spring !== null ? (Date.now() - animation.start) / 1000 / spring.duration : (Date.now() - animation.start) / this.gestureSettleDuration;
        const x = spring !== null ? spring.value((Date.now() - animation.start) / 1000) : animation.from + (animation.to - animation.from) * easeOutCubic(t);
        if (animation.visual !== true) {
            this.do(() => desktop.setScroll(x, spring !== null));
        }
        if (t >= 1 || (spring !== null && spring.duration === 0)) {
            this.stopGestureAnimation();
            this.gestureAnimationDone();
        }
    }
    stopGestureAnimation() {
        this.gestureAnimation = null;
        this.gestureAnimationTimer.stop();
    }
    gestureFocusTarget(desktop) {
        this.do((clientManager, desktopManager) => {
            const focusedWindow = Workspace.activeWindow === null ? null : clientManager.findTiledWindow(Workspace.activeWindow);
            desktop.gestureScrollFinish(focusedWindow, Workspace.activeWindow !== null && focusedWindow === null, desktop === this.getDesktopUnderPointer());
        });
    }
    gestureAnimationDone() {
        this.do((clientManager, desktopManager) => {
            const focusedWindow = Workspace.activeWindow === null ? null : clientManager.findTiledWindow(Workspace.activeWindow);
            const currentDesktop = this.getGestureDesktop();
            this.gestureDesktop = null;
            if (currentDesktop !== undefined) {
                // the focus does not follow a swipe on a desktop that is not the current one
                currentDesktop.gestureScrollFinish(focusedWindow, Workspace.activeWindow !== null && focusedWindow === null, currentDesktop === this.getDesktopUnderPointer());
            }
        });
    }
    // the fingers moved down: without natural scrolling that goes to the desktop below, like niri (up goes above)
    gestureSwipeDesktop(down, natural) {
        this.gestureSwitchDesktop(down ? 1 : -1, natural);
    }
    // natural: the touchpad has natural scrolling on, which flips the swipe like it flips the view scroll (niri)
    gestureSwitchDesktop(offset, natural = false) {
        if (!this.gestureDesktopSwitch) {
            return;
        }
        if (natural) {
            offset = -offset;
        }
        // the output under the pointer, like the effect's own swipe and niri's: not the one with the focus
        const output = this.getOutputUnderPointer() ?? this.getFocusedOutput();
        const index = Workspace.desktops.indexOf(currentDesktopOn(output)) + offset;
        if (index >= 0 && index < Workspace.desktops.length) {
            gotoDesktop(Workspace.desktops[index], "swipe", output);
        }
    }
    releaseKeyBindings() {
        this.keyBindingsReleased = true;
        return this.keyBindings;
    }
    // the constructor threw: tear down what exists, each part on its own (the ones after the failure are not there)
    abortConstruction() {
        const steps = [
            () => this.workspaceSignalManager.destroy(),
            () => this.gestureEndDelayer.destroy(),
            () => this.gestureAnimationTimer.destroy(),
            () => this.minSizeTimer.destroy(),
            () => this.screenResizedDelayer.destroy(),
            () => this.closeRelayoutDelayer.destroy(),
            () => this.focusPasser.destroy(),
            () => this.overview.close(),
            () => this.dynamicDesktops.destroy(),
            () => this.ownsKeyBindings && this.keyBindings.destroy(),
            () => this.clientManager.destroy(true),
            () => this.desktopManager.destroy(),
        ];
        for (const step of steps) {
            try {
                step();
            }
            catch (error) {
                // that part was not built yet
            }
        }
    }
    destroy(forReload = false) {
        this.overview.close();
        this.dynamicDesktops.destroy();
        this.gestureEndDelayer.destroy();
        this.gestureAnimationTimer.destroy();
        this.minSizeTimer.destroy();
        this.focusPasser.destroy();
        this.closeRelayoutDelayer.destroy();
        this.screenResizedDelayer.destroy();
        this.workspaceSignalManager.destroy();
        if (!this.keyBindingsReleased) {
            this.keyBindings.destroy();
        }
        this.clientManager.destroy(forReload);
        this.desktopManager.destroy();
    }
    onDesktopChanged() {
        this.rememberShownDesktops();
        this.dynamicDesktops.onDesktopChanged();
    }
    isPerScreenDesktops() {
        if (!this.perScreenSeen && Workspace.screens.length > 1) {
            const first = currentDesktopOn(Workspace.screens[0]);
            this.perScreenSeen = Workspace.screens.some(output => currentDesktopOn(output) !== first);
        }
        return this.perScreenSeen;
    }
    rememberShownDesktops() {
        this.isPerScreenDesktops();
        for (const output of Workspace.screens) {
            const now = currentDesktopOn(output);
            const before = this.shownDesktops.get(output.name);
            if (before !== undefined && before !== now) {
                this.previousDesktops.set(output.name, before);
            }
            this.shownDesktops.set(output.name, now);
        }
    }
    getPreviousDesktop(output) {
        return this.previousDesktops.get(output.name) ?? null;
    }
    getFocusedOutput() {
        return this.desktopManager.getFocusedOutput();
    }
    // the desktop shown on the focused output
    getFocusedKwinDesktop() {
        return this.desktopManager.getCurrentKwinDesktop();
    }
    onScreenResized(outputChanged = false) {
        if (outputChanged) {
            for (const desktop of this.desktopManager.getAllDesktops()) {
                desktop.onScreenChanged();
            }
        }
        this.screenResizedDelayer.run();
    }
}
World.settingsStartTimeout = 10000;
var ClientState;
(function (ClientState) {
    class Docked {
        constructor(world, kwinClient) {
            this.world = world;
            this.signalManager = Docked.initSignalManager(world, kwinClient);
            world.onScreenResized();
        }
        destroy(passFocus) {
            this.signalManager.destroy();
            this.world.onScreenResized();
        }
        static initSignalManager(world, kwinClient) {
            const manager = new SignalManager();
            manager.connect(kwinClient.frameGeometryChanged, () => {
                world.onScreenResized();
            });
            return manager;
        }
    }
    ClientState.Docked = Docked;
})(ClientState || (ClientState = {}));
var ClientState;
(function (ClientState) {
    class Floating {
        constructor(world, client, config, limitHeight, tileAfterFullScreen = false, recoverTiling = false) {
            this.recoverDelayer = null;
            this.raisedKeepAbove = false; // Kiri set keepAbove, so it takes it back
            this.client = client;
            this.config = config;
            setWindowFloating(String(client.kwinClient.internalId), true);
            if (config.floatingKeepAbove) {
                this.raisedKeepAbove = !client.kwinClient.keepAbove;
                client.kwinClient.keepAbove = true;
            }
            if (limitHeight && client.kwinClient.tile === null) {
                Floating.limitHeight(client);
            }
            const kwinClient = client.kwinClient;
            if (recoverTiling || tileAfterFullScreen) {
                // debounced: a window that is on two desktops for a moment (Pager drag) or on none (lock, sleep).
                // A window Kiri floated by itself (on all desktops, not resizable yet) is tiled once it is on one
                // desktop; one the user floated by hand stays floating
                this.recoverDelayer = new Delayer(1000, () => {
                    world.do((clientManager, desktopManager) => {
                        // still on several desktops (or none): leave it there rather than pull it onto one
                        if (Clients.canTileNow(kwinClient) && (recoverTiling || !clientManager.wasToggledManually(kwinClient))) {
                            clientManager.tileClientIfPossible(kwinClient);
                        }
                    });
                });
            }
            this.signalManager = Floating.initSignalManager(world, this.client, kwinClient, tileAfterFullScreen, this.recoverDelayer);
        }
        destroy(passFocus) {
            setWindowFloating(String(this.client.kwinClient.internalId), false);
            this.signalManager.destroy();
            this.recoverDelayer?.destroy();
            if (this.raisedKeepAbove) {
                this.client.kwinClient.keepAbove = false;
            }
        }
        static limitHeight(client) {
            const placementArea = Workspace.clientArea(0 /* ClientAreaOption.PlacementArea */, client.kwinClient.output, Clients.getKwinDesktopApprox(client.kwinClient));
            const clientRect = client.kwinClient.frameGeometry;
            // a window that was mapped at 0x0 or 1x1 never had a real width of its own: it keeps the column's
            const width = client.preferredWidth < Floating.minFloatingWidth ? Math.max(clientRect.width.round(), 1) : client.preferredWidth;
            client.place(clientRect.x.round(), clientRect.y.round(), width, Math.min(clientRect.height.round(), Math.round(placementArea.height / 2)));
        }
        static initSignalManager(world, client, kwinClient, tileAfterFullScreen, recoverDelayer) {
            const manager = new SignalManager();
            if (recoverDelayer !== null) {
                manager.connect(kwinClient.desktopsChanged, () => recoverDelayer.run());
                manager.connect(kwinClient.activitiesChanged, () => recoverDelayer.run());
            }
            if (tileAfterFullScreen) {
                // floating only because Kiri could not tile it when it appeared (games that are not resizable
                // until they go full-screen, or leave it): try again whenever full-screen mode changes
                manager.connect(kwinClient.fullScreenChanged, () => {
                    world.do((clientManager, desktopManager) => {
                        clientManager.tileClientIfPossible(kwinClient);
                    });
                });
            }
            // niri: a floating window is dragged as a floating one; the other mouse button turns it into a tiled drag
            manager.connect(kwinClient.interactiveMoveResizeStarted, () => {
                if (kwinClient.move) {
                    world.do((clientManager, desktopManager) => clientManager.floatingDragStarted(client));
                }
            });
            manager.connect(kwinClient.minimizedChanged, () => {
                if (kwinClient.minimized) {
                    world.do((clientManager, desktopManager) => clientManager.floatingMinimized(kwinClient));
                }
                else {
                    // it may have been put on one desktop while minimized
                    recoverDelayer?.run();
                }
            });
            manager.connect(kwinClient.tileChanged, () => {
                // on X11, this fires after `frameGeometryChanged`
                if (kwinClient.tile !== null) {
                    world.do((clientManager, desktopManager) => {
                        clientManager.pinClient(kwinClient);
                    });
                }
            });
            manager.connect(kwinClient.frameGeometryChanged, () => {
                // on Wayland, this fires after `tileChanged`
                if (kwinClient.tile !== null) {
                    world.do((clientManager, desktopManager) => {
                        clientManager.pinClient(kwinClient);
                    });
                }
            });
            return manager;
        }
    }
    // TODO: move to `Tiled.restoreClientAfterTiling`
    Floating.minFloatingWidth = 40;
    ClientState.Floating = Floating;
})(ClientState || (ClientState = {}));
var ClientState;
(function (ClientState) {
    class Manager {
        constructor(initialState) {
            this.state = initialState;
        }
        setState(constructNewState, passFocus) {
            if (this.state instanceof ClientState.Shell) {
                return; // Plasma's own windows stay as they are
            }
            this.state.destroy(passFocus);
            // the old state is gone: if the new one cannot be built, the window is left to KWin, and the old state is
            // not destroyed a second time when the window closes
            try {
                this.state = constructNewState();
            }
            catch (error) {
                this.state = new Released();
                throw error;
            }
        }
        getState() {
            return this.state;
        }
        destroy(passFocus) {
            this.state.destroy(passFocus);
        }
    }
    ClientState.Manager = Manager;
    // the window of a state that failed to start: nothing of Kiri is left on it
    class Released {
        destroy(passFocus) { }
    }
})(ClientState || (ClientState = {}));
var ClientState;
(function (ClientState) {
    class Pinned {
        constructor(world, pinManager, desktopManager, kwinClient, config) {
            this.raisedKeepAbove = false; // Kiri set keepAbove, so it takes it back
            this.kwinClient = kwinClient;
            this.pinManager = pinManager;
            this.desktopManager = desktopManager;
            this.config = config;
            setWindowFloating(String(kwinClient.internalId), true);
            if (config.floatingKeepAbove) {
                this.raisedKeepAbove = !kwinClient.keepAbove;
                kwinClient.keepAbove = true;
            }
            this.signalManager = Pinned.initSignalManager(world, pinManager, kwinClient);
        }
        destroy(passFocus) {
            setWindowFloating(String(this.kwinClient.internalId), false);
            this.signalManager.destroy();
            if (this.raisedKeepAbove) {
                this.kwinClient.keepAbove = false;
            }
            this.pinManager.removeClient(this.kwinClient);
            for (const desktop of this.desktopManager.getDesktopsForClient(this.kwinClient)) {
                desktop.onPinsChanged();
            }
        }
        static initSignalManager(world, pinManager, kwinClient) {
            const manager = new SignalManager();
            let oldActivities = kwinClient.activities;
            let oldDesktops = kwinClient.desktops;
            manager.connect(kwinClient.tileChanged, () => {
                if (kwinClient.tile === null) {
                    world.do((clientManager, desktopManager) => {
                        clientManager.unpinClient(kwinClient);
                    });
                }
            });
            manager.connect(kwinClient.frameGeometryChanged, () => {
                if (kwinClient.tile === null) {
                    world.do((clientManager, desktopManager) => {
                        clientManager.unpinClient(kwinClient);
                    });
                    return;
                }
                world.do((clientManager, desktopManager) => {
                    for (const desktop of desktopManager.getDesktopsForClient(kwinClient)) {
                        desktop.onPinsChanged();
                    }
                });
            });
            manager.connect(kwinClient.minimizedChanged, () => {
                world.do((clientManager, desktopManager) => {
                    for (const desktop of desktopManager.getDesktopsForClient(kwinClient)) {
                        desktop.onPinsChanged();
                    }
                });
            });
            manager.connect(kwinClient.desktopsChanged, () => {
                const changedDesktops = oldDesktops.length === 0 || kwinClient.desktops.length === 0 ?
                    [] :
                    union(oldDesktops, kwinClient.desktops);
                world.do((clientManager, desktopManager) => {
                    for (const desktop of desktopManager.getDesktops(kwinClient.activities, changedDesktops)) {
                        desktop.onPinsChanged();
                    }
                });
                oldDesktops = kwinClient.desktops;
            });
            manager.connect(kwinClient.activitiesChanged, () => {
                const changedActivities = oldActivities.length === 0 || kwinClient.activities.length === 0 ?
                    [] :
                    union(oldActivities, kwinClient.activities);
                world.do((clientManager, desktopManager) => {
                    for (const desktop of desktopManager.getDesktops(changedActivities, kwinClient.desktops)) {
                        desktop.onPinsChanged();
                    }
                });
                oldActivities = kwinClient.activities;
            });
            return manager;
        }
    }
    ClientState.Pinned = Pinned;
})(ClientState || (ClientState = {}));
var ClientState;
(function (ClientState) {
    // Plasma's own windows: Kiri never lays out, moves or decorates them
    class Shell {
        destroy(passFocus) { }
    }
    ClientState.Shell = Shell;
})(ClientState || (ClientState = {}));
var ClientState;
(function (ClientState) {
    class Tiled {
        constructor(world, client, grid, placement) {
            this.pendingMaximized = null;
            this.userResize = { grid: null };
            this.fullScreenFrame = { pending: false };
            if (client.ownNoBorder === null) {
                client.ownNoBorder = client.kwinClient.noBorder;
            }
            this.defaultState = { skipSwitcher: client.kwinClient.skipSwitcher, noBorder: client.ownNoBorder, keepAbove: client.kwinClient.keepAbove, keepBelow: client.kwinClient.keepBelow, frame: Tiled.ownFrame(client, Tiled.ownArea(client)), maximized: Tiled.wasMaximized(client, Tiled.ownArea(client)) };
            if (this.defaultState.frame !== null) {
                Tiled.ownFrames.set(String(client.kwinClient.internalId), this.defaultState.frame);
            }
            Tiled.prepareClientForTiling(client, grid.config);
            let column;
            let window;
            if (placement !== undefined && placement.column !== null && grid.hasColumn(placement.column)) {
                column = placement.column;
                const after = placement.after === null ? null : column.getWindows().includes(placement.after) ? placement.after : undefined;
                window = new Window(client, column, after);
            }
            else if (placement !== undefined) {
                const left = placement.leftColumn !== null && grid.hasColumn(placement.leftColumn) ? placement.leftColumn : placement.leftColumn === null && placement.atStart === true ? null : grid.getLastColumn();
                column = new Column(grid, left);
                window = new Window(client, column);
            }
            else {
                const previousColumn = grid.getLastFocusedColumn();
                const scrollX = grid.desktop.getScrollX();
                column = new Column(grid, previousColumn ?? grid.getLastColumn());
                window = new Window(client, column);
                grid.onColumnOpened(column, previousColumn, scrollX);
            }
            this.window = window;
            this.relayoutDelayer = new Delayer(Tiled.maxExternalFrameGeometryChangedIntervalMs, () => {
                world.do(() => window.column.grid.desktop.onLayoutChanged());
            });
            // KWin does not take a geometry for a window that is being maximized or restored: the layout reacts when it
            // is done
            this.maximizedDelayer = new Delayer(0, () => {
                const mode = this.pendingMaximized;
                this.pendingMaximized = null;
                if (mode !== null) {
                    world.do(() => { window.onMaximizedChanged(mode); });
                }
            });
            // KWin changes the frame of a window entering or leaving full-screen before it sets the flag: the layout
            // waits for the flag
            this.fullScreenDelayer = new Delayer(0, () => {
                this.fullScreenFrame.pending = false;
                world.do(() => window.onFrameGeometryChanged());
            });
            this.signalManager = Tiled.initSignalManager(world, window, grid.config, this.relayoutDelayer, this.maximizedDelayer, this.fullScreenDelayer, this.fullScreenFrame, this.userResize, mode => { this.pendingMaximized = mode; });
        }
        destroy(passFocus) {
            this.signalManager.destroy();
            this.relayoutDelayer.destroy();
            this.maximizedDelayer.destroy();
            this.fullScreenDelayer.destroy();
            this.window.client.userResizeIgnored = false;
            if (this.userResize.grid !== null) {
                this.userResize.grid.onUserResizeFinished();
                this.userResize.grid = null;
            }
            const window = this.window;
            const grid = window.column.grid;
            const client = window.client;
            window.destroy(passFocus);
            Tiled.ownFrames.delete(String(client.kwinClient.internalId));
            Tiled.restoreClientAfterTiling(client, grid.config, this.defaultState, grid.desktop.clientArea);
        }
        static initSignalManager(world, window, config, relayoutDelayer, maximizedDelayer, fullScreenDelayer, fullScreenFrame, userResize, setPendingMaximized) {
            const client = window.client;
            const kwinClient = client.kwinClient;
            const manager = new SignalManager();
            manager.connect(kwinClient.desktopsChanged, () => {
                world.do((clientManager, desktopManager) => {
                    const desktop = desktopManager.getDesktopForClient(kwinClient, window.column.grid.desktop.outputName);
                    if (desktop === undefined) {
                        // windows on multiple desktops are not supported; the window is tiled again when the desktop settles
                        clientManager.floatClient(client, true);
                        return;
                    }
                    Tiled.moveWindowToGrid(window, desktop.grid);
                });
            });
            manager.connect(kwinClient.activitiesChanged, () => {
                world.do((clientManager, desktopManager) => {
                    const desktop = desktopManager.getDesktopForClient(kwinClient, window.column.grid.desktop.outputName);
                    if (desktop === undefined) {
                        // windows on multiple activities are not supported (see above)
                        clientManager.floatClient(client, true);
                        return;
                    }
                    Tiled.moveWindowToGrid(window, desktop.grid);
                });
            });
            manager.connect(kwinClient.minimizedChanged, () => {
                console.assert(kwinClient.minimized);
                world.do((clientManager, desktopManager) => {
                    clientManager.minimizeClient(kwinClient);
                });
            });
            manager.connect(kwinClient.maximizedAboutToChange, (maximizedMode) => {
                setPendingMaximized(maximizedMode);
                maximizedDelayer.run();
            });
            let moving = false;
            let resizing = false;
            let resizeStartWidth = 0;
            let resizeNeighbor;
            let resizeRequest = null;
            let resizeStart = Qt.rect(0, 0, 0, 0);
            let resizeStepped = false;
            let lastResizeStart = null;
            let resizeIgnored = false;
            let resizeHeld = null; // the window's frame while a resize that niri would not start is dragged
            let dragStart = null;
            let dragLimit = 0;
            let dragHome = { x: 0, y: 0 };
            manager.connect(kwinClient.interactiveMoveResizeStarted, () => {
                if (kwinClient.move) {
                    if (config.untileOnDrag) {
                        // niri: the window stays in the grid until the pointer has travelled 256 px
                        dragStart = { x: Workspace.cursorPos.x, y: Workspace.cursorPos.y };
                        dragHome = { x: kwinClient.frameGeometry.x, y: kwinClient.frameGeometry.y };
                        dragLimit = ClientManager.dragStartDistance;
                        // the other mouse button takes it out of the grid at once, as a floating window
                        world.do((clientManager, desktopManager) => clientManager.setDragPending(client, () => {
                            if (dragStart !== null) {
                                dragStart = null;
                                moving = false;
                                clientManager.setDragPending(client, null);
                                clientManager.floatForDrag(client, true);
                            }
                        }));
                    }
                    moving = true;
                    return;
                }
                if (kwinClient.resize) {
                    // niri's double resize-click: the same edge again within 400 ms toggles the full width or resets the
                    // height
                    const edges = Tiled.resizeEdgesUnderCursor(kwinClient);
                    const now = Date.now();
                    const last = lastResizeStart;
                    if (edges === 0) {
                        // niri: the middle of a window has no resize edge, so Mod+right click there does nothing (KWin
                        // would resize from the bottom-right corner)
                        lastResizeStart = null;
                        client.userResizeIgnored = true;
                        resizeIgnored = true;
                        resizeHeld = roundQtRect(kwinClient.frameGeometry);
                        return;
                    }
                    lastResizeStart = edges === 0 ? null : { time: now, edges: edges };
                    if (edges !== 0 && last !== null && now - last.time <= Tiled.doubleClickTimeMs) {
                        lastResizeStart = null;
                        const common = edges & last.edges;
                        client.userResizeIgnored = true;
                        resizeIgnored = true;
                        world.doResizeEdgeDoubleClick(window, (common & Tiled.edgesLeftRight) !== 0, (common & Tiled.edgesTopBottom) !== 0);
                        return;
                    }
                    resizing = true;
                    resizeRequest = roundQtRect(kwinClient.frameGeometry);
                    resizeStart = resizeRequest;
                    resizeStepped = false;
                    resizeStartWidth = window.column.getWidth();
                    if (config.resizeNeighborColumn) {
                        const resizeNeighborColumn = Tiled.getResizeNeighborColumn(window);
                        if (resizeNeighborColumn !== null) {
                            resizeNeighbor = {
                                column: resizeNeighborColumn,
                                startWidth: resizeNeighborColumn.getWidth(),
                            };
                        }
                    }
                    userResize.grid = window.column.grid;
                    userResize.grid.onUserResizeStarted();
                }
            });
            // like niri, the neighbours get the geometry the pointer asks for before the client has committed it
            manager.connect(kwinClient.interactiveMoveResizeStepped, (geometry) => {
                if (resizeHeld !== null) {
                    client.setFrame(resizeHeld);
                    return;
                }
                if (!resizing || resizeRequest === null) {
                    return;
                }
                resizeStepped = true;
                const asked = roundQtRect(geometry);
                let requested = asked;
                const previous = resizeRequest;
                const leftEdge = requested.x !== resizeStart.x;
                const column = window.column;
                if (requested.width !== resizeStart.width && column.grid.desktop.centersWhileResizing(column, column.grid.getLastFocusedColumn() === column)) {
                    // niri doubles the pointer's travel while the view keeps the column centered
                    const width = resizeStart.width + 2 * (requested.width - resizeStart.width);
                    requested = Qt.rect(leftEdge ? resizeStart.x + resizeStart.width - width : requested.x, requested.y, width, requested.height);
                }
                resizeRequest = requested;
                let allowed = requested;
                world.do(() => { allowed = window.column.onUserResizeRequested(window, requested, previous, leftEdge); });
                if (allowed.width !== asked.width || allowed.height !== asked.height || allowed.x !== asked.x) {
                    resizeRequest = allowed;
                    client.setFrame(allowed);
                }
            });
            manager.connect(kwinClient.interactiveMoveResizeFinished, () => {
                if (dragStart !== null) {
                    world.do((clientManager, desktopManager) => clientManager.setDragPending(client, null));
                }
                dragStart = null;
                setVisualPosition(String(kwinClient.internalId), null);
                if (moving) {
                    moving = false;
                    world.do(() => window.column.grid.desktop.onLayoutChanged()); // move the dragged window back to its position
                }
                if (resizeIgnored) {
                    resizeIgnored = false;
                    resizeHeld = null;
                    client.userResizeIgnored = false;
                    world.do(() => window.column.grid.desktop.onLayoutChanged());
                }
                if (resizing) {
                    resizing = false;
                    resizeRequest = null;
                    resizeNeighbor = undefined;
                    (userResize.grid ?? window.column.grid).onUserResizeFinished();
                    userResize.grid = null;
                }
            });
            const externalFrameGeometryChangedRateLimiter = new RateLimiter(4, Tiled.maxExternalFrameGeometryChangedIntervalMs);
            // separate budget for putting the window back, and a pause after it runs out, so that a window
            // KWin keeps moving (on-screen keyboard) is left to the delayer instead of being fought over
            const putBackRateLimiter = new RateLimiter(4, Tiled.maxExternalFrameGeometryChangedIntervalMs);
            let putBackPausedUntil = 0;
            const canPutBack = () => {
                const now = Date.now();
                if (now < putBackPausedUntil) {
                    return false;
                }
                if (putBackRateLimiter.acquire()) {
                    return true;
                }
                putBackPausedUntil = now + 5 * Tiled.maxExternalFrameGeometryChangedIntervalMs;
                return false;
            };
            manager.connect(kwinClient.frameGeometryChanged, (oldGeometry) => {
                // on Wayland, this fires after `tileChanged`
                if (kwinClient.tile !== null) {
                    world.do((clientManager, desktopManager) => {
                        clientManager.pinClient(kwinClient);
                    });
                    return;
                }
                if (dragStart !== null) {
                    const dx = Workspace.cursorPos.x - dragStart.x;
                    const dy = Workspace.cursorPos.y - dragStart.y;
                    const squared = dx * dx + dy * dy;
                    if (squared >= dragLimit * dragLimit) {
                        dragStart = null;
                        moving = false;
                        world.do((clientManager, desktopManager) => {
                            clientManager.setDragPending(client, null);
                            clientManager.floatForDrag(client);
                        });
                    }
                    else {
                        // niri's rubber band (limit 0.5, stiffness 1): the effect paints the window at (1 - 1 / (2x +
                        // 1)) / 2 of the travel
                        const x = squared / (dragLimit * dragLimit);
                        const factor = (1 - 1 / (2 * x + 1)) / 2;
                        setVisualPosition(String(kwinClient.internalId), [Math.round(dragHome.x + dx * factor), Math.round(dragHome.y + dy * factor)]);
                    }
                    return;
                }
                const newGeometry = roundQtRect(client.kwinClient.frameGeometry);
                if (rectEquals(oldGeometry, newGeometry)) {
                    // no real changes, nothing to do
                    return;
                }
                const oldCenterX = oldGeometry.x + oldGeometry.width / 2;
                const oldCenterY = oldGeometry.y + oldGeometry.height / 2;
                const newCenterX = newGeometry.x + newGeometry.width / 2;
                const newCenterY = newGeometry.y + newGeometry.height / 2;
                const dx = Math.round(newCenterX - oldCenterX);
                const dy = Math.round(newCenterY - oldCenterY);
                if (dx !== 0 || dy !== 0) {
                    // TODO: instead of passing dx and dy, remember relative (to the parent) x and y for each
                    // transient window and use them for `moveTransients` and `ensureTransientsVisible`
                    client.moveTransients(dx, dy);
                }
                if (kwinClient.resize) {
                    if (resizeIgnored) {
                        return;
                    }
                    world.do(() => {
                        if (newGeometry.width !== oldGeometry.width) {
                            window.column.onUserResizeWidth(resizeStartWidth, newGeometry.width - resizeStartWidth, newGeometry.x !== oldGeometry.x, resizeNeighbor);
                        }
                        if (!resizeStepped && newGeometry.height !== oldGeometry.height) {
                            // like niri: the dragged window gets the height under the pointer, the rest shares what is left
                            const top = newGeometry.y !== oldGeometry.y;
                            if (!(top && window.column.isTopWindow(window))) {
                                window.column.setFixedHeight(window, newGeometry.height, null);
                            }
                        }
                    });
                }
                else if (window.column.grid.isUserResizing() && !client.isManipulatingGeometry(newGeometry)) {
                    world.do(() => window.column.grid.desktop.onLayoutChanged());
                }
                else if (client.windowedFullScreen && kwinClient.fullScreen && !window.column.grid.isUserResizing() &&
                    Clients.isFrameFullScreenSize(kwinClient)) {
                    world.do(() => window.column.grid.desktop.onLayoutChanged());
                }
                else if (config.tileMaximized && client.getMaximizedMode() !== 0 /* MaximizedMode.Unmaximized */ && !kwinClient.move &&
                    !window.column.grid.isUserResizing() && !client.isManipulatingGeometry(newGeometry)) {
                    // KWin pulls a maximized window back until 100 px of it are in the work area, for one when a
                    // full-screen neighbour gets activated. In the grid it has its place in the strip like any other
                    // column, and kiri_swipe paints it from where it is, so it jumped when a swipe settled
                    const moved = client.getMovedByKwinFrom(newGeometry, oldGeometry);
                    if (moved !== null && moved.onlyMoved && isOnShownDesktop(kwinClient)) {
                        // KWin moves the window by itself too (e.g. for the on-screen keyboard): putting it back at once
                        // would start a loop, so past the limit the relayout is left to the delayer
                        if (canPutBack()) {
                            client.place(moved.rect.x, moved.rect.y, moved.rect.width, moved.rect.height);
                        }
                        else {
                            relayoutDelayer.run();
                        }
                    }
                }
                else if (!window.column.grid.isUserResizing() &&
                    !client.isManipulatingGeometry(newGeometry) &&
                    client.getMaximizedMode() === 0 /* MaximizedMode.Unmaximized */ &&
                    // without a title bar a screen-sized frame looks like full-screen geometry, also right after leaving
                    // full-screen mode
                    // not using `kwinClient.fullScreen` because it may not be set yet at this point
                    (!Clients.isFullScreenGeometry(kwinClient) || (config.hideTitlebars && !kwinClient.fullScreen))) {
                    if (kwinClient.fullScreenable && !client.windowedFullScreen && Clients.isFrameFullScreenSize(kwinClient) !== kwinClient.fullScreen) {
                        fullScreenFrame.pending = true;
                        fullScreenDelayer.run();
                        return;
                    }
                    const moved = kwinClient.move ? null : client.getMovedByKwinFrom(newGeometry, oldGeometry);
                    if (moved !== null) {
                        // the position is not Kiri's: put the window back
                        if (isOnShownDesktop(kwinClient)) {
                            // limited, or KWin and Kiri (e.g. with the on-screen keyboard) move the window back and
                            // forth without end and freeze the compositor
                            if (canPutBack()) {
                                client.place(moved.rect.x, moved.rect.y, moved.rect.width, moved.rect.height);
                            }
                            else {
                                relayoutDelayer.run();
                                return;
                            }
                        }
                        else {
                            window.column.grid.desktop.onLayoutChanged();
                            return;
                        }
                    }
                    if (moved !== null && moved.onlyMoved) {
                        return;
                    }
                    if (client.takeLearnedHeight()) {
                        world.do(() => {
                            window.onFrameGeometryChanged();
                            window.column.resizeWindows();
                        });
                    }
                    else if (externalFrameGeometryChangedRateLimiter.acquire()) {
                        world.do(() => window.onFrameGeometryChanged());
                    }
                    else {
                        relayoutDelayer.run();
                    }
                }
            });
            manager.connect(kwinClient.keepAboveChanged, () => {
                window.onKeepAboveChanged();
            });
            manager.connect(kwinClient.fullScreenChanged, () => {
                if (fullScreenFrame.pending) {
                    fullScreenFrame.pending = false;
                    fullScreenDelayer.stop();
                    if (!kwinClient.fullScreen) {
                        world.do(() => window.onLeftFullScreenFrame());
                    }
                }
                world.do((clientManager, desktopManager) => {
                    // some clients only turn out to be untileable after exiting full-screen mode
                    if (!Clients.canTileEver(kwinClient) || clientManager.tiledOnlyWhileFullScreen(kwinClient)) {
                        // a game that is not resizable is tiled again the next time it goes full-screen
                        clientManager.floatClient(client, false, Clients.isFixedSize(kwinClient));
                        return;
                    }
                    window.onFullScreenChanged(kwinClient.fullScreen);
                    if (config.hideTitlebars && !kwinClient.fullScreen) {
                        client.setNoBorder(true);
                    }
                });
            });
            manager.connect(kwinClient.tileChanged, () => {
                // on X11, this fires after `frameGeometryChanged`
                if (kwinClient.tile !== null) {
                    world.do((clientManager, desktopManager) => {
                        clientManager.pinClient(kwinClient);
                    });
                }
            });
            return manager;
        }
        // niri's resize_edges_under: the pointer's third of the window says the edges (1 left, 2 right, 4 top, 8 bottom)
        static resizeEdgesUnderCursor(kwinClient) {
            const frame = kwinClient.frameGeometry;
            const x = Workspace.cursorPos.x - frame.x;
            const y = Workspace.cursorPos.y - frame.y;
            let edges = 0;
            if (x < frame.width / 3) {
                edges |= 1;
            }
            else if (2 * frame.width / 3 < x) {
                edges |= 2;
            }
            if (y < frame.height / 3) {
                edges |= 4;
            }
            else if (2 * frame.height / 3 < y) {
                edges |= 8;
            }
            return edges;
        }
        static getResizeNeighborColumn(window) {
            const eps = 20; // Detect edge near the edge as well
            const kwinClient = window.client.kwinClient;
            const column = window.column;
            if (Workspace.cursorPos.x > rectRightRound(kwinClient.clientGeometry) - eps) {
                return column.grid.getRightColumn(column);
            }
            else if (Workspace.cursorPos.x < kwinClient.clientGeometry.x.round() + eps) {
                return column.grid.getLeftColumn(column);
            }
            else {
                return null;
            }
        }
        static moveWindowToGrid(window, grid) {
            if (grid === window.column.grid) {
                // window already on the given grid
                return;
            }
            const newColumn = new Column(grid, grid.getLastFocusedColumn() ?? grid.getLastColumn());
            const passFocus = window.isFocused() ? 2 /* FocusPassing.Type.OnUnfocus */ : 0 /* FocusPassing.Type.None */;
            window.moveToColumn(newColumn, true, passFocus);
        }
        // the area of the screen the window is on now (not of the grid it is tiled in: that may be another screen)
        static ownArea(client) {
            return Workspace.clientArea(2 /* ClientAreaOption.MaximizeArea */, client.kwinClient.output, Clients.getKwinDesktopApprox(client.kwinClient));
        }
        // maximized when it was tiled (Kiri un-maximizes tiled windows; Plasma mode maximizes it again)
        static wasMaximized(client, area) {
            const kwinClient = client.kwinClient;
            if (kwinClient.fullScreen || kwinClient.tile !== null || !kwinClient.maximizable) {
                return false;
            }
            if (client.getMaximizedMode() !== undefined) {
                return client.getMaximizedMode() === 3 /* MaximizedMode.Maximized */;
            }
            const frame = roundQtRect(kwinClient.frameGeometry);
            return frame.width >= area.width && frame.height >= area.height;
        }
        // where the window was before it was tiled: Plasma mode puts it back there (null: full screen or maximized, or off this screen)
        static ownFrame(client, area) {
            const kwinClient = client.kwinClient;
            if (kwinClient.fullScreen || kwinClient.tile !== null || (client.getMaximizedMode() ?? 0 /* MaximizedMode.Unmaximized */) !== 0 /* MaximizedMode.Unmaximized */) {
                return null;
            }
            let frame = roundQtRect(kwinClient.frameGeometry);
            // the last run of the script (a fast switch) put the window back, but it has not moved yet: still the tile
            const saved = Tiled.savedOwnFrames.get(String(kwinClient.internalId));
            if (saved !== undefined && Date.now() - saved.at < Tiled.fastSwitchMs) {
                const near = (index, value) => Math.abs(saved.tile[index] - value) <= 1;
                // a client takes the move and the size at different times: either may still be the tile's
                if ((near(0, frame.x) && near(1, frame.y)) || (near(2, frame.width) && near(3, frame.height))) {
                    frame = Qt.rect(saved.own[0], saved.own[1], saved.own[2], saved.own[3]);
                }
            }
            if (frame.width <= 0 || frame.height <= 0 || Tiled.wasMaximized(client, area)) {
                return null;
            }
            const centerX = frame.x + frame.width / 2;
            const centerY = frame.y + frame.height / 2;
            return centerX >= area.x && centerX <= rectRight(area) && centerY >= area.y && centerY <= rectBottom(area) ? frame : null;
        }
        static prepareClientForTiling(client, config) {
            if (config.skipSwitcher) {
                client.kwinClient.skipSwitcher = true;
            }
            if (config.hideTitlebars) {
                client.setNoBorder(true);
            }
            if (client.kwinClient.fullScreen && !config.tileFullScreen) {
                if (config.maximizedKeepAbove) {
                    client.kwinClient.keepAbove = true;
                }
            }
            else {
                if (config.tiledKeepBelow) {
                    client.kwinClient.keepBelow = true;
                }
                client.kwinClient.keepAbove = false;
            }
            if (client.kwinClient.tile !== null) {
                client.setMaximize(false, true); // disable quick tile mode
                client.kwinClient.tile = null; // a window that Plasma quick-tiled before Kiri started joins the layout
            }
            client.setMaximize(false, false);
        }
        static restoreClientAfterTiling(client, config, defaultState, screenSize) {
            if (config.skipSwitcher) {
                client.kwinClient.skipSwitcher = defaultState.skipSwitcher;
            }
            // the window's own layering comes back (a pinned window stays above, a window sent below stays below)
            if (config.tiledKeepBelow) {
                client.kwinClient.keepBelow = defaultState.keepBelow;
            }
            if (defaultState.keepAbove) {
                client.kwinClient.keepAbove = true;
            }
            if (config.offScreenOpacity < 1.0) {
                client.setBaseOpacity(1.0);
            }
            // the script stopping (Plasma mode) leaves a full-screen or maximized window as it is
            // a minimized full-screen window stays full-screen in the grid and comes back that way
            if (!client.scriptStopping && !(config.tileFullScreen && client.kwinClient.minimized)) {
                client.setFullScreen(false);
            }
            if (config.hideTitlebars && !client.keepTitlebarHidden) {
                client.setNoBorder(defaultState.noBorder);
                client.ownNoBorder = null;
            }
            if (client.kwinClient.tile === null && !client.scriptStopping) {
                client.setMaximize(false, false);
            }
            if (client.reloading) {
                return;
            }
            if (client.scriptStopping && client.kwinClient.fullScreen) {
                // a full-screen window waits outside its screen while another window is shown (on another screen's rows
                // too): it goes back onto its screen
                const area = roundQtRect(Workspace.clientArea(4 /* ClientAreaOption.FullScreenArea */, client.kwinClient.output, Clients.getKwinDesktopApprox(client.kwinClient)));
                const frame = roundQtRect(client.kwinClient.frameGeometry);
                const centerX = frame.x + frame.width / 2;
                const centerY = frame.y + frame.height / 2;
                const outside = centerX < area.x || centerX > rectRight(area) || centerY < area.y || centerY > rectBottom(area);
                const apart = client.windowedFullScreen ? outside : !rectEquals(frame, area);
                if (apart) {
                    // KWin takes no frame for a full-screen window: leaving and entering full screen puts it back
                    client.setFullScreen(false);
                    client.setFullScreen(true);
                }
            }
            else if (client.scriptStopping && defaultState.maximized && !client.kwinClient.fullScreen) {
                client.setMaximize(true, true);
            }
            else if (client.scriptStopping && defaultState.frame !== null && !client.kwinClient.fullScreen && client.getMaximizedMode() !== 3 /* MaximizedMode.Maximized */) {
                const frame = defaultState.frame;
                // the window was moved to another output while tiled: its old place is on the first output, it stays on this one
                const area = Tiled.ownArea(client);
                const centerX = frame.x + frame.width / 2;
                const centerY = frame.y + frame.height / 2;
                if (centerX >= area.x && centerX <= rectRight(area) && centerY >= area.y && centerY <= rectBottom(area)) {
                    client.place(frame.x, frame.y, frame.width, frame.height);
                }
                else {
                    const width = Math.min(frame.width, area.width);
                    const height = Math.min(frame.height, area.height);
                    client.place(Math.min(Math.max(frame.x, area.x), rectRight(area) - width), Math.min(Math.max(frame.y, area.y), rectBottom(area) - height), width, height);
                }
            }
            else if (!client.keepTitlebarHidden) {
                client.ensureVisible(screenSize);
            }
        }
    }
    // where each tiled window was before it was tiled (by id), and what the last run of the script saved
    Tiled.ownFrames = new Map();
    Tiled.savedOwnFrames = new Map();
    Tiled.fastSwitchMs = 10000;
    Tiled.maxExternalFrameGeometryChangedIntervalMs = 1000;
    Tiled.doubleClickTimeMs = 400;
    Tiled.edgesLeftRight = 3;
    Tiled.edgesTopBottom = 12;
    ClientState.Tiled = Tiled;
})(ClientState || (ClientState = {}));
var ClientState;
(function (ClientState) {
    class TiledMinimized {
        constructor(world, client, slot = null, maximized = null, savedWidth = null) {
            this.savedWidth = savedWidth;
            this.signalManager = TiledMinimized.initSignalManager(world, client, slot, maximized);
        }
        destroy(passFocus) {
            this.signalManager.destroy();
        }
        static initSignalManager(world, client, slot, maximized) {
            const manager = new SignalManager();
            manager.connect(client.kwinClient.minimizedChanged, () => {
                console.assert(!client.kwinClient.minimized);
                world.do((clientManager, desktopManager) => {
                    const desktop = desktopManager.getDesktopForClient(client.kwinClient, slot?.grid.desktop.outputName);
                    if (desktop !== undefined) {
                        clientManager.tileClient(client, desktop.grid, slot !== null && slot.grid === desktop.grid ? slot.placement : undefined);
                        if (maximized !== null && !client.kwinClient.fullScreen) {
                            client.setMaximize(maximized === 3 /* MaximizedMode.Maximized */ || maximized === 2 /* MaximizedMode.Horizontally */, maximized === 3 /* MaximizedMode.Maximized */ || maximized === 1 /* MaximizedMode.Vertically */);
                        }
                    }
                    else {
                        clientManager.floatClient(client);
                    }
                });
            });
            return manager;
        }
    }
    ClientState.TiledMinimized = TiledMinimized;
})(ClientState || (ClientState = {}));
// `savedState` is what the previous run of the script saved (see Kiri.saveState); empty on a first start
function init(savedState = "") {
    const config = loadConfig();
    return new Kiri(config, new World(config, null, Kiri.parseState(savedState)));
}
