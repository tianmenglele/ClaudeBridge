(function (root) {
  'use strict';
  function createWizardBusy() {
    const state = { on: false, op: '', label: '', startedAt: 0, gen: 0 };
    const listeners = [];
    function notify() {
      const snap = get();
      for (const fn of listeners) {
        try { fn(snap); } catch (e) { /* ignore listener errors */ }
      }
    }
    function get() {
      return {
        on: state.on,
        op: state.op,
        label: state.label,
        startedAt: state.startedAt,
        gen: state.gen,
        elapsedMs: state.on ? Date.now() - state.startedAt : 0
      };
    }
    function begin(op, label) {
      if (state.on) {
        return { ok: false, gen: state.gen, reason: 'busy', label: state.label, op: state.op };
      }
      state.gen += 1;
      state.on = true;
      state.op = String(op || '');
      state.label = String(label || '正在处理…');
      state.startedAt = Date.now();
      notify();
      return { ok: true, gen: state.gen };
    }
    function end(gen) {
      if (gen != null && gen !== state.gen) return false;
      state.on = false;
      state.op = '';
      state.label = '';
      notify();
      return true;
    }
    function stale(gen) { return gen !== state.gen; }
    function isOn() { return state.on; }
    function onChange(fn) { if (typeof fn === 'function') listeners.push(fn); return fn; }
    return { begin, end, stale, get, isOn, onChange };
  }
  function isBusyModalActive(busy) {
    return !!(busy && busy.on);
  }
  function shouldBlockBackgroundEvent(busy, inDialog) {
    return isBusyModalActive(busy) && !inDialog;
  }
  function nextTrappedFocusIndex(count, current, shift) {
    const n = count | 0;
    if (n <= 0) return 0;
    let i = current | 0;
    if (shift) return (i - 1 + n) % n;
    return (i + 1) % n;
  }
  const api = { createWizardBusy, isBusyModalActive, shouldBlockBackgroundEvent, nextTrappedFocusIndex };
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) {
    root.createWizardBusy = createWizardBusy;
    root.isBusyModalActive = isBusyModalActive;
    root.shouldBlockBackgroundEvent = shouldBlockBackgroundEvent;
    root.nextTrappedFocusIndex = nextTrappedFocusIndex;
  }
})(typeof window !== 'undefined' ? window : typeof global !== 'undefined' ? global : this);
