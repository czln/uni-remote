'use strict';
const {t}=require('../shared/i18n-main.mjs');

// Native enum UROutputState. Treat missing symbols, failures and future
// values as unknown. No polling result is a permit for a later input event.
const READY=1, ASLEEP=2, EMPTY=3, INACTIVE=4;
const SLEEP_MESSAGE=t('main.outputPolicy.sleep',null,'zh-CN');
const UNKNOWN_MESSAGE=t('main.outputPolicy.unknown',null,'zh-CN');
const LAYOUT_MESSAGE=t('main.outputPolicy.layout',null,'zh-CN');
function outputPolicy(machine,platform=process.platform) {
  const mac=platform==='darwin';
  function read() {
    if (!mac) return READY;
    try {return machine?.outputState?.();} catch {return 0;}
  }
  function ready() {
    if (!mac || !machine?.primaryDrawable) return read()===READY;
    try {return machine.primaryDrawable()===true;} catch {return false;}
  }
  function requireReady(changeLayout=false) {
    if (!changeLayout && ready()) return;
    const state=read();
    if (changeLayout && (state===ASLEEP || state===INACTIVE)) {
      // An inactive macOS fallback is not a physical monitor. The native
      // factory repeats both the hardware and online-output checks.
      try {if (machine?.bareConsole?.()===true) return;} catch {}
    }
    if (state===ASLEEP || state===INACTIVE) throw Error(t('main.outputPolicy.sleep'));
    if (state!==READY && !(changeLayout && state===EMPTY)) throw Error(t('main.outputPolicy.unknown'));
    if (mac && changeLayout) {
      let permitted=false;
      try {permitted=machine?.layoutPermitted?.()===true;} catch {}
      if (!permitted) throw Error(t('main.outputPolicy.layout'));
    }
  }
  return {ready,requireReady};
}
module.exports={outputPolicy,SLEEP_MESSAGE,UNKNOWN_MESSAGE,LAYOUT_MESSAGE};
