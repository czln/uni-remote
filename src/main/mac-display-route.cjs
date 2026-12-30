'use strict';
const {setTimeout:delay}=require('node:timers/promises');
const {t}=require('../shared/i18n-main.mjs');

// Routing and identity come from the host. A viewer can select a mode
// but cannot name a display or grant wake permission in a start message.
const DETACHED=1, PHYSICAL=2, SLEEPING=3, NO_MAIN=4;
function readPhysical(machine) {
  try {return machine?.physicalState?.();} catch {return 0;}
}
function routeMatches(machine,route) {
  const state=readPhysical(machine);
  if (route==='headless') return state===DETACHED;
  return route==='physical' ? state===PHYSICAL :
    route==='extension' && (state===PHYSICAL || state===SLEEPING);
}
const sleeping=machine=>readPhysical(machine)===SLEEPING;

async function macDisplayRoute({machine,independent,alive}) {
  if (alive()!==true) throw Error(t('core.app.systemSessionChanged'));
  switch (readPhysical(machine)) {
    case DETACHED:
      if (!independent) throw Error(t('main.outputPolicy.noPhysical'));
      return 'headless';
    case PHYSICAL:
    case SLEEPING: return independent ? 'extension' : 'physical';
    case NO_MAIN: throw Error(t('main.outputPolicy.noPhysicalMain'));
    default: throw Error(t('main.outputPolicy.unknown'));
  }
}

async function wakeAfterConsent({machine,authorized,ask,locked,wait=delay}) {
  const main=machine?.display?.extensionMain?.();
  function check() {
    if (!authorized() || machine.display?.extensionMain?.()!==main) throw Error(t('main.outputPolicy.changed'));
    const state=readPhysical(machine);
    if (![PHYSICAL,SLEEPING].includes(state)) throw Error(t('main.outputPolicy.changed'));
    return state;
  }
  if (check()===PHYSICAL) return;
  if (!Number.isInteger(main) || typeof machine.wakePhysical!=='function' ||
      typeof machine.finishDetached!=='function' || await ask?.()!==true)
    throw Error(t('main.outputPolicy.sleep'));
  if (check()===PHYSICAL) return;
  const token=machine.wakePhysical(main,locked===true);
  if (!token) throw Error(t('main.outputPolicy.sleep'));
  try {
    // The native activity assertion is released automatically after 5s.
    for (let i=0;i<50;i++) {
      await wait(100);
      if (check()===PHYSICAL && machine.primaryDrawable?.()===true) return;
    }
    throw Error(t('main.outputPolicy.wakeFailed'));
  } finally {machine.finishDetached(token);}
}

// Standby is not a veto. First try the actual extension on the untouched
// layout. If that failed and the physical output is still asleep, stop the
// failed lease before offering a one-shot system wake to the operator.
async function tryExtension({machine,authorized,acquire,cleanup,wake}) {
  const asleep=sleeping(machine);
  try {return await acquire();}
  catch (error) {
    if (!asleep || !authorized() || !routeMatches(machine,'extension')) throw error;
    await cleanup();
    if (!authorized() || !routeMatches(machine,'extension')) throw error;
    // Registration can itself wake the original panel. Retry against the
    // now-drawable layout without issuing another activity in that case.
    if (sleeping(machine)) await wake();
    if (!authorized() || !routeMatches(machine,'extension')) throw error;
    return acquire();
  }
}
module.exports={macDisplayRoute,routeMatches,sleeping,wakeAfterConsent,tryExtension};
