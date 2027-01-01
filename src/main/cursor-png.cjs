'use strict';
const {deflateSync}=require('node:zlib');
const {STD_CURSORS,isStandardCursor,createCursorCache}=require('../shared/cursor.mjs');

const signature=Buffer.from('89504e470d0a1a0a','hex');
const crcTable=Uint32Array.from({length:256},(_,i)=>{
  for (let j=0;j<8;j++) i=(i>>>1)^((i&1)?0xedb88320:0);
  return i;
});
function crc(bytes) {
  let n=0xffffffff;
  for (const byte of bytes) n=crcTable[(n^byte)&255]^(n>>>8);
  return (~n)>>>0;
}
function chunk(type,data) {
  const buf=Buffer.allocUnsafe(data.length+12);
  buf.writeUInt32BE(data.length);
  buf.write(type,4);
  buf.set(data,8);
  buf.writeUInt32BE(crc(buf.subarray(4,-4)),buf.length-4);
  return buf;
}
const end=chunk('IEND',Buffer.alloc(0));
const dimension=n=>Number.isInteger(n) && n>=1 && n<=128;
function encodeCursorPng(w,h,rgba) {
  if (!dimension(w) || !dimension(h) || !(rgba instanceof Uint8Array) || rgba.length!==w*h*4)
    throw RangeError('Invalid cursor bitmap');
  const header=Buffer.alloc(13);
  header.writeUInt32BE(w);
  header.writeUInt32BE(h,4);
  header.set([8,6],8);
  const stride=w*4;
  const raw=Buffer.alloc((stride+1)*h);
  for (let y=0;y<h;y++) raw.set(rgba.subarray(y*stride,(y+1)*stride),y*(stride+1)+1);
  return Buffer.concat([signature,chunk('IHDR',header),chunk('IDAT',deflateSync(raw,{level:1})),end]);
}

// Only accept the single-frame RGBA format above. Bound the actual decoded
// dimensions before a peer-supplied data URL reaches Chromium.
function validPng(png,w,h) {
  if (typeof png!=='string' || png.length>65536 || png.length%4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(png)) return false;
  const bytes=Buffer.from(png,'base64');
  return bytes.length>57 && bytes.subarray(0,8).equals(signature) &&
    bytes.readUInt32BE(8)===13 && bytes.toString('latin1',12,16)==='IHDR' &&
    bytes.readUInt32BE(16)===w && bytes.readUInt32BE(20)===h && bytes[24]===8 && bytes[25]===6 &&
    !bytes[26] && !bytes[27] && !bytes[28] && bytes.readUInt32BE(29)===crc(bytes.subarray(12,29)) &&
    bytes.readUInt32BE(33)===bytes.length-57 && bytes.toString('latin1',37,41)==='IDAT' &&
    bytes.readUInt32BE(bytes.length-16)===crc(bytes.subarray(37,-16)) && bytes.subarray(-12).equals(end);
}
const hotspot=(v,pixels,scale)=>Math.max(0,Math.min(Math.ceil(pixels/scale)-1,Math.round(v)));
function readCursor(msg) {
  const {visible,std,id,w,h,hx,hy,scale,png}=msg;
  const count=Object.keys(msg).length; // includes type
  if (typeof visible!=='boolean') return;
  if (!visible) return count===2 ? {visible} : undefined;
  if (std!==undefined) return count===3 && isStandardCursor(std) ? {visible,std} : undefined;
  if (typeof id!=='string' || !/^[0-9a-f]{16}$/i.test(id)) return;
  if (count===3) return {visible,id};
  if (count!==9 || !dimension(w) || !dimension(h) || !Number.isFinite(hx) || !Number.isFinite(hy) ||
      !Number.isFinite(scale) || scale<0.5 || scale>4 || !validPng(png,w,h)) return;
  return {visible,id,w,h,hx:hotspot(hx,w,scale),hy:hotspot(hy,h,scale),scale,png};
}

function cursorMessage(snapshot,sent) {
  const {visible,stdCode,id,rgba}=snapshot;
  if (!visible) return {type:'cursor',visible:false};
  if (stdCode) return {type:'cursor',visible,std:STD_CURSORS[stdCode]};
  const ref={type:'cursor',visible,id};
  let {w,h,hx,hy,scale}=snapshot;
  if (sent.get(id)===scale) return ref;
  let png=encodeCursorPng(w,h,rgba).toString('base64');
  // Even completely incompressible RGBA fits the wire budget at 108x108.
  if (png.length>65536) {
    const ratio=108/Math.max(w,h);
    const width=Math.round(w*ratio),height=Math.round(h*ratio);
    const small=Buffer.allocUnsafe(width*height*4);
    for (let y=0;y<height;y++) for (let x=0;x<width;x++) {
      const i=4*(Math.floor(y/ratio)*w+Math.floor(x/ratio));
      small.set(rgba.subarray(i,i+4),4*(y*width+x));
    }
    const adjusted=Math.max(1,scale*ratio);
    hx*=ratio*scale/adjusted;
    hy*=ratio*scale/adjusted;
    scale=adjusted;
    w=width;
    h=height;
    png=encodeCursorPng(w,h,small).toString('base64');
  }
  return {...ref,w,h,hx,hy,scale,png};
}

module.exports={STD_CURSORS,isStandardCursor,createCursorCache,encodeCursorPng,readCursor,cursorMessage};
