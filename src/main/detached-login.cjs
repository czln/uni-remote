'use strict';
const {setTimeout:delay}=require('node:timers/promises');
const {supportedSize}=require('./host-display.cjs');
const {t}=require('../shared/i18n-main.mjs');

// The login and desktop phases have different native session guards.
// A clear hardware inventory alone cannot authorize either refresh.
async function prepareDetachedLogin({machine,authorized,mode,desktop=false,trace=()=>{},keepAwake,wait=delay}) {
  const refresh=desktop ? machine?.refreshDetachedDesktop : machine?.refreshDetached;
  const eligible=()=>desktop ? machine.bareConsole?.()===true : machine.loginOutput.eligible()===true;
  if (!mode || !supportedSize(mode.width,mode.height) || ![60,120].includes(mode.fps) ||
      (!desktop && !machine?.loginOutput) || typeof refresh!=='function' ||
      typeof machine.finishDetached!=='function' || typeof machine.detachedDrawable!=='function')
    throw Error(t('main.detachedLogin.notEnabled'));
  function check() {
    if (authorized()!==true || machine.physicallyDetached()!==true)
      throw Error(t('main.detachedLogin.envOrAuthChanged'));
  }
  for (let i=0;i<3;i++) {check();await wait(120);}
  check();
  const initial=machine.outputState();
  trace('detached',initial);
  // A detached Mac can report a drawable fallback long after the lock
  // window has gone blank. Never request activity on an arbitrary display.
  const drawable=initial===1 && machine.detachedDrawable()===true;
  const fallback=!desktop && drawable && machine.detachedFallback?.()===true;
  const retiring=drawable && !fallback && machine.detachedRetiring?.()===true;
  // Keep the verified headless session awake before releasing the short
  // activity assertion. Session teardown owns this separate blocker.
  function hold() {
    if (!keepAwake) return;
    check();
    keepAwake();
  }
  if (drawable && !fallback && !retiring) {hold();return null;}
  if ([2,3,4].includes(initial) && eligible()) {hold();return mode;}
  if (!fallback && !retiring && ![2,4].includes(initial)) throw Error(t('main.detachedLogin.outputUnverified'));
  let token=0;
  try {
    check();
    if (fallback && machine.detachedFallback()!==true) throw Error(t('main.detachedLogin.fallbackChanged'));
    if (retiring) trace('retiring',1);
    token=refresh.call(machine);
    trace('refresh',token?1:0);
    if (!token && !eligible())
      throw Error(t('main.detachedLogin.refreshFailed'));
    hold();
    let stable=0,previous=-1;
    for (let i=0;i<44;i++) {
      await wait(80);
      check();
      const state=machine.outputState();
      if (state!==previous) {
        trace('output',state);previous=state;stable=0;
      }
      if (fallback && (state!==1 || machine.detachedFallback()!==true))
        throw Error(t('main.detachedLogin.fallbackChanged'));
      // A deferred removal can leave the released screen active at its old
      // resolution. Only a stable system fallback or bare console can replace it.
      if (retiring && state===1 && machine.detachedFallback?.()!==true) {
        stable=0;
        if (machine.detachedRetiring?.()===true) continue;
        throw Error(t('main.detachedLogin.outputUnverified'));
      }
      if (state===1 && machine.detachedDrawable()===true) {
        if (++stable>=3) return null;
      } else if ([2,3,4].includes(state) && eligible()) {
        if (++stable>=3) return mode;
      } else stable=0;
    }
    check();
    if (!retiring && eligible()) return mode;
    trace('output',-1);
    throw Error(t('main.detachedLogin.staleDisplayRecord'));
  } finally {
    if (token) machine.finishDetached(token);
  }
}
module.exports={prepareDetachedLogin};
