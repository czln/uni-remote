'use strict';

// A lock notification may race the read back from the console or be missed
// entirely (for example when the host starts while already locked).
function consoleMode({session,lockEvent,asleep,disposed,canAuthenticate,requiresSession=false}) {
  if (asleep || disposed) return 'blocked';
  if ((requiresSession || session!==undefined) && (!session?.known || !session.console || !session.loginDone)) return 'blocked';
  if (lockEvent || session?.locked) return session?.locked && canAuthenticate ? 'login' : 'blocked';
  return 'desktop';
}
function sameScreen(a,b) {
  return !!a && !!b && a.id===b.id && a.scaleFactor===b.scaleFactor &&
    ['height','width','x','y'].every(k=>a.bounds?.[k]===b.bounds?.[k]);
}
module.exports={consoleMode,sameScreen};
