import { t } from '../shared/i18n.mjs';
import '../shared/i18n-ui.mjs';

// history.snapshot() returns a shallow slice of immutable records. Holding
// it here preserves the click-time sample set while the dialog is open.
export function createExportSender(command,notify) {
  let pending;
  function begin(id,rows,chunked) {
    if (pending || !id || !Array.isArray(rows) || !rows.length || rows.length>1800) return false;
    // Older offline GUI fixtures run at most 45 seconds without a pull peer.
    if (!chunked && rows.length>64) return false;
    try {
      const token=chunked ? crypto.randomUUID() : undefined;
      pending={id,token,rows,offset:0};
      command('exportStats',chunked ? {token,count:rows.length} : rows,id);
      return true;
    } catch {
      pending=undefined;
      return false;
    }
  }
  function cancel() {
    const tx=pending;
    pending=undefined;
    if (tx?.token) {
      try {command('exportCancel',{token:tx.token},tx.id);} catch {}
    }
  }
  function pull({id,token,offset,count}) {
    const tx=pending;
    if (!tx?.token || id!==tx.id || token!==tx.token) return;
    if (tx.rows && offset===tx.offset && count===Math.min(32,tx.rows.length-offset)) {
      const rows=tx.rows.slice(offset,offset+count);
      tx.offset+=count;
      if (tx.offset===tx.rows.length) tx.rows=null;
      try {command('exportChunk',{token,offset,rows},id);return;} catch {}
    }
    cancel();
    notify(t('ui.export.interrupted'));
  }
  function result({id,token,message}) {
    if (!pending || pending.id!==id || pending.token!==token) return;
    pending=undefined;
    notify(message);
  }
  return {begin,cancel,pull,result};
}
