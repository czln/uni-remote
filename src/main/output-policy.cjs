'use strict';

// Native enum UROutputState. Treat missing symbols, failures and future
// values as unknown. No polling result is a permit for a later input event.
const READY=1, ASLEEP=2, EMPTY=3, INACTIVE=4;
const SLEEP_MESSAGE='被控 Mac 的显示输出正在休眠。为避免点亮物理屏幕，已停止采集和键鼠输入。';
const UNKNOWN_MESSAGE='无法确认被控 Mac 的显示输出状态。为避免点亮物理屏幕，已停止连接。';
const LAYOUT_MESSAGE='当前无法安全切换独立主屏。为避免唤醒外接显示器，未更改显示布局。';
function outputPolicy(machine,platform=process.platform) {
  const mac=platform==='darwin';
  function read() {
    if (!mac) return READY;
    try {return machine?.outputState?.();} catch {return 0;}
  }
  function ready() {return read()===READY;}
  function requireReady(changeLayout=false) {
    const state=read();
    if (changeLayout && (state===ASLEEP || state===INACTIVE)) {
      // An inactive macOS fallback is not a physical monitor. The native
      // factory repeats both the hardware and online-output checks.
      try {if (machine?.bareConsole?.()===true) return;} catch {}
    }
    if (state===ASLEEP || state===INACTIVE) throw Error(SLEEP_MESSAGE);
    if (state!==READY && !(changeLayout && state===EMPTY)) throw Error(UNKNOWN_MESSAGE);
    if (mac && changeLayout) {
      let permitted=false;
      try {permitted=machine?.layoutPermitted?.()===true;} catch {}
      if (!permitted) throw Error(LAYOUT_MESSAGE);
    }
  }
  return {ready,requireReady};
}
module.exports={outputPolicy,SLEEP_MESSAGE,UNKNOWN_MESSAGE,LAYOUT_MESSAGE};
