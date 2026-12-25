'use strict';

// Only called in the main process for validated events from the active peer.
function createMac(ffi,loginOwner,outputReady) {
  const cg = ffi.load('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics');
  const cf = ffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation');
  const point = ffi.struct({ x: 'double', y: 'double' });
  const pointer = 'void *';
  const mouse = cg.func('CGEventCreateMouseEvent', pointer, [pointer, 'uint32_t', point, 'uint32_t']);
  const key = cg.func('CGEventCreateKeyboardEvent', pointer, [pointer, 'uint16_t', 'bool']);
  const wheel = cg.func('CGEventCreateScrollWheelEvent2', pointer,
    [pointer, 'uint32_t', 'uint32_t', 'int32_t', 'int32_t', 'int32_t']);
  const setFlags = cg.func('CGEventSetFlags', 'void', [pointer, 'uint64_t']);
  const setField = cg.func('CGEventSetIntegerValueField', 'void', [pointer, 'uint32_t', 'int64_t']);
  // Authentication events are addressed only to the native-verified Apple
  // login process. Never fall back to a global event if it is unavailable.
  const post = loginOwner ? cg.func('CGEventPostToPid', 'void', ['int32_t', pointer])
    : cg.func('CGEventPost', 'void', ['uint32_t', pointer]);
  const release = cf.func('CFRelease', 'void', [pointer]);

  function emit(event, flags, field, value) {
    if (!event) throw new Error('无法创建 macOS 输入事件');
    try {
      setFlags(event, flags);
      if (field !== undefined) setField(event, field, value);
      if (loginOwner) {
        const pid=loginOwner();
        if (!Number.isSafeInteger(pid) || pid<2 || pid>0x7fffffff) return;
        if (outputReady?.()!==true) throw Error('显示输出已暂停，已停止键鼠输入。');
        post(pid,event);
      } else {
        if (outputReady?.()!==true) throw Error('显示输出已暂停，已停止键鼠输入。');
        post(0,event); // kCGHIDEventTap
      }
    } finally {
      release(event);
    }
  }

  // Each row gives CoreGraphics' button index, down, up and drag event types.
  const buttons = [[0, 1, 2, 6], [2, 25, 26, 27], [1, 3, 4, 7]];
  let click;
  return {
    position({ x, y }, bounds) {
      // CoreGraphics wants global points, not Retina backing-store pixels.
      return {
        x: bounds.x + Math.min(bounds.width - 1, Math.floor(x * bounds.width)),
        y: bounds.y + Math.min(bounds.height - 1, Math.floor(y * bounds.height))
      };
    },
    move(p, pressed, flags) {
      const b = buttons[pressed];
      emit(mouse(null, b ? b[3] : 5, p, b ? b[0] : 0), flags);
    },
    button(index, down, p, flags) {
      const [button, press, lift] = buttons[index];
      if (down) {
        const now = performance.now();
        const multiple = click && click.index === index && now - click.time < 450 &&
          Math.hypot(click.p.x - p.x, click.p.y - p.y) <= 4;
        click = { index, time: now, p, count: multiple ? Math.min(3, click.count + 1) : 1 };
      }
      emit(mouse(null, down ? press : lift, p, button), flags, 1, click?.index === index ? click.count : 1);
    },
    key(code, down, flags, repeat) {
      emit(key(null, code.mac, down), flags, 8, repeat ? 1 : 0);
    },
    wheel(dx, dy, flags) {
      emit(wheel(null, 0, 2, -dy, -dx, 0), flags);
    },
    reset() { click = undefined; }
  };
}

function createWindows(ffi) {
  const user = ffi.load('user32.dll');
  const send = user.func('SendInput', 'uint32_t', ['uint32_t', 'void *', 'int32_t']);
  // INPUT has a DWORD type and an aligned union of MOUSEINPUT/KEYBDINPUT.
  // Zero-filled padding and dwExtraInfo are required on both architectures.
  const wide = ffi.sizeof('void *') === 8;
  const offset = wide ? 8 : 4;
  const size = wide ? 40 : 28;
  function emit(input) {
    if (send(1, input, size) !== 1) throw new Error('Windows 未接受输入，请检查桌面状态和应用权限');
  }
  function mouse(flags, data, p) {
    const input = Buffer.alloc(size);
    if (p) {
      input.writeInt32LE(p.x, offset);
      input.writeInt32LE(p.y, offset + 4);
      flags |= 0x8001; // ABSOLUTE | MOVE. Without VIRTUALDESK the OS targets
                       // the primary screen directly, even with mixed DPI.
    }
    input.writeInt32LE(data, offset + 8);
    input.writeUInt32LE(flags, offset + 12);
    emit(input);
  }
  const buttons = [[2, 4], [32, 64], [8, 16]];
  return {
    position({ x, y }) { return { x: Math.round(x * 65535), y: Math.round(y * 65535) }; },
    move(p) { mouse(0, 0, p); },
    button(index, down, p) { mouse(buttons[index][down ? 0 : 1], 0, p); },
    key(code, down) {
      const input = Buffer.alloc(size);
      input.writeUInt32LE(1, 0); // INPUT_KEYBOARD
      input.writeUInt16LE(code.win & 255, offset + 2);
      const extended = code.win > 255 ? 1 : 0;
      input.writeUInt32LE(8 | extended | (down ? 0 : 2), offset + 4); // SCANCODE | EXTENDEDKEY | KEYUP
      emit(input);
    },
    wheel(dx, dy) {
      // Chromium's conventional 100 CSS-pixel detent maps to WHEEL_DELTA.
      if (dy) mouse(0x0800, -Math.round(dy * 1.2));
      if (dx) mouse(0x1000, Math.round(dx * 1.2));
    },
    reset() {}
  };
}

module.exports = { createMac, createWindows };
