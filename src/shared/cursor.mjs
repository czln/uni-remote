// Native CursorStd indices. Index zero is a custom bitmap.
export const STD_CURSORS=Object.freeze([null,'default','text','vertical-text','pointer',
  'ew-resize','ns-resize','nwse-resize','nesw-resize','n-resize','s-resize','e-resize','w-resize',
  'col-resize','row-resize','crosshair','move','grab','grabbing','not-allowed','wait','progress',
  'copy','alias','context-menu','zoom-in','zoom-out','help']);
export const isStandardCursor=name=>typeof name==='string' && STD_CURSORS.includes(name);

export function createCursorCache(limit=64) {
  const entries=new Map();
  return {
    get size(){return entries.size;},
    clear(){entries.clear();},
    get(key) {
      const value=entries.get(key);
      if (entries.delete(key)) entries.set(key,value);
      return value;
    },
    set(key,value) {
      entries.delete(key);
      entries.set(key,value);
      if (entries.size>limit) entries.delete(entries.keys().next().value);
    }
  };
}
