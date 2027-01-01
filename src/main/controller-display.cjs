'use strict';
const {MIN_DISPLAY_WIDTH,MIN_DISPLAY_HEIGHT,MAX_DISPLAY_WIDTH,MAX_DISPLAY_HEIGHT}=require('./host-display.cjs');

const positive=n=>Number.isFinite(n) && n>0;
const floorEven=v=>Math.floor(v/2+1e-6)*2;
const usable=size=>size.width>=MIN_DISPLAY_WIDTH && size.height>=MIN_DISPLAY_HEIGHT;

function matchingMetrics(metrics,bounds,id) {
  return metrics && metrics.screenNumber===id && Math.abs(metrics.frameWidth-bounds.width)<=1 &&
    Math.abs(metrics.frameHeight-bounds.height)<=1 ? metrics : null;
}

const workAreaTop=(bounds,workArea)=>Math.max(0,(workArea?.y??bounds.y??0)-(bounds.y??0));

function computeControllerDisplay({platform,id,displayId=id,bounds,workArea,scaleFactor,internal,
  fullscreenContentBounds,macScreenMetrics,maxWidth=MAX_DISPLAY_WIDTH,maxHeight=MAX_DISPLAY_HEIGHT}) {
  let {width,height}=bounds;
  macScreenMetrics=platform==='darwin' ? matchingMetrics(macScreenMetrics,bounds,displayId) : null;
  if (platform==='darwin') {
    if (fullscreenContentBounds) {
      ({width,height}=fullscreenContentBounds);
    } else if (macScreenMetrics) {
      const {frameWidth,frameHeight,safeTop,visibleTop,menuBarVisibleInFullscreen}=macScreenMetrics;
      const top=safeTop>0 ? Math.max(safeTop,visibleTop) : menuBarVisibleInFullscreen ? visibleTop : 0;
      width=frameWidth;
      height=Math.max(1,frameHeight-top);
    } else {
      // The Dock can shrink either axis of workArea but disappears in fullscreen.
      const top=workAreaTop(bounds,workArea);
      if (internal && top>=30) height=Math.max(1,height-top);
    }
  }
  if (!positive(width) || !positive(height)) return null;
  const scale=positive(macScreenMetrics?.scaleFactor) ? macScreenMetrics.scaleFactor :
    positive(scaleFactor) ? scaleFactor : 1;
  const fullscreen={width:Math.round(width*scale),height:Math.round(height*scale)};
  const fit=(w,h,k=Math.min(1,maxWidth/w,maxHeight/h))=>({width:floorEven(w*k),height:floorEven(h*k)});
  const high=fit(fullscreen.width,fullscreen.height);
  if (!usable(high)) return null;
  let low=null;
  if (scale>1.05) low=fit(width,height);
  else if (high.width>=2560 || high.height>=1440)
    low=fit(high.width,high.height,Math.min(0.75,1080/high.height));
  if (low && (!usable(low) || (low.width>=high.width && low.height>=high.height))) low=null;
  return {displayId,scaleFactor:scale,fullscreen,low,high};
}

function readControllerDisplay({win,screen,native,platform,topExclusionCache}) {
  try {
    if (win.isDestroyed?.()) return null;
    const display=screen.getDisplayMatching(win.getBounds());
    const {id,bounds,scaleFactor,workArea,internal}=display;
    let macScreenMetrics,fullscreenContentBounds;
    if (platform==='darwin') {
      try {macScreenMetrics=matchingMetrics(native?.windowScreenMetrics?.(win.getNativeWindowHandle()),bounds,id);} catch {}
      const {width,height}=bounds;
      const calibration={width,height,safeTop:macScreenMetrics?.safeTop,
        visibleTop:macScreenMetrics?.visibleTop??workAreaTop(bounds,workArea),
        menuBarVisibleInFullscreen:macScreenMetrics?.menuBarVisibleInFullscreen};
      const cached=topExclusionCache?.get(id);
      if (cached) {
        if (Object.keys(calibration).every(key=>cached[key]===calibration[key]))
          fullscreenContentBounds={width,height:height-cached.top};
        else topExclusionCache.delete(id);
      }
      if (win.isFullScreen()) {
        const content=win.getContentBounds();
        const top=height-content.height;
        // Exit animations can retain the entire width while shrinking vertically.
        if (content.width===width && top>=0 && top<=80 &&
            (content.y===undefined || Math.abs(content.y-(bounds.y??0)-top)<=1)) {
          fullscreenContentBounds=content;
          topExclusionCache?.set(id,{top,...calibration});
        }
      }
    }
    return computeControllerDisplay({platform,id,bounds,scaleFactor,workArea,internal,
      fullscreenContentBounds,macScreenMetrics});
  } catch { return null; } // The selected display may have just disappeared.
}

module.exports={computeControllerDisplay,readControllerDisplay};
