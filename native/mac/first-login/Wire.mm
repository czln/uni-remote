#include "Wire.h"
#include <cmath>

namespace {
// DOM physical codes only, in the same order as src/main/input.cjs.
// No arbitrary numeric keycodes or text, and no system shortcut modifiers.
struct PhysicalKey { __unsafe_unretained NSString *code; uint32_t number; };
const PhysicalKey keys[]={
    {@"Escape",53}, {@"Backquote",50},
    {@"Digit1",18}, {@"Digit2",19}, {@"Digit3",20}, {@"Digit4",21}, {@"Digit5",23},
    {@"Digit6",22}, {@"Digit7",26}, {@"Digit8",28}, {@"Digit9",25}, {@"Digit0",29},
    {@"Minus",27}, {@"Equal",24}, {@"Backspace",51}, {@"Tab",48},
    {@"KeyQ",12}, {@"KeyW",13}, {@"KeyE",14}, {@"KeyR",15}, {@"KeyT",17},
    {@"KeyY",16}, {@"KeyU",32}, {@"KeyI",34}, {@"KeyO",31}, {@"KeyP",35},
    {@"BracketLeft",33}, {@"BracketRight",30}, {@"Backslash",42},
    {@"KeyA",0}, {@"KeyS",1}, {@"KeyD",2}, {@"KeyF",3}, {@"KeyG",5},
    {@"KeyH",4}, {@"KeyJ",38}, {@"KeyK",40}, {@"KeyL",37},
    {@"Semicolon",41}, {@"Quote",39}, {@"Enter",36}, {@"IntlBackslash",10},
    {@"KeyZ",6}, {@"KeyX",7}, {@"KeyC",8}, {@"KeyV",9}, {@"KeyB",11},
    {@"KeyN",45}, {@"KeyM",46}, {@"Comma",43}, {@"Period",47}, {@"Slash",44},
    {@"Space",49}, {@"ShiftLeft",56}, {@"ShiftRight",60},
    {@"ArrowLeft",123}, {@"ArrowRight",124}, {@"ArrowDown",125}, {@"ArrowUp",126},
    {@"Delete",117}, {@"Numpad0",82}, {@"Numpad1",83}, {@"Numpad2",84},
    {@"Numpad3",85}, {@"Numpad4",86}, {@"Numpad5",87}, {@"Numpad6",88},
    {@"Numpad7",89}, {@"Numpad8",91}, {@"Numpad9",92}, {@"NumpadDecimal",65},
    {@"NumpadDivide",75}, {@"NumpadMultiply",67}, {@"NumpadSubtract",78},
    {@"NumpadAdd",69}, {@"NumpadEnter",76}
};

// Foundation validates JSON. First bound its nesting and count raw members
// so that duplicate keys (including escaped aliases) cannot be silently lost.
unsigned memberCount(NSData *data) {
    if (![data isKindOfClass:NSData.class] || !data.length || data.length>4096) return 0;
    const auto *bytes=static_cast<const uint8_t *>(data.bytes);
    unsigned count=0,depth=0;
    bool quoted=false,escaped=false;
    uint8_t prev=0;
    for (NSUInteger i=0;i<data.length;++i) {
        const auto c=bytes[i];
        if (c<' ' && c!='\t') return 0;
        if (quoted) {
            if (escaped) escaped=false;
            else if (c=='\\') escaped=true;
            else if (c=='"') quoted=false;
            continue;
        }
        if (c==' ' || c=='\t') continue;
        if (prev==':' && c=='-') return 0; // All numeric fields are non-negative.
        if (c>=0x80 || c=='/' || c=='[' || c==']') return 0;
        if (c=='"') quoted=true;
        if (c=='{' && ++depth>3) return 0;
        if (c=='}') {
            if (!depth || prev==',') return 0;
            --depth;
        }
        if (c==':' && ++count>12) return 0; // envelope + display opt-in start + settings
        prev=c;
    }
    return quoted || depth || prev!='}' ? 0 : count;
}

unsigned parsedCount(NSDictionary *dict) {
    unsigned count=static_cast<unsigned>(dict.count);
    for (id kid in dict.objectEnumerator)
        if ([kid isKindOfClass:NSDictionary.class]) count+=parsedCount(kid);
    return count;
}
bool flag(id value) {
    return value && CFGetTypeID((__bridge CFTypeRef)value)==CFBooleanGetTypeID();
}
bool flag(id value,bool expected) { return flag(value) && bool([value boolValue])==expected; }
bool number(id value) { return [value isKindOfClass:NSNumber.class] && !flag(value); }
bool integerNumber(id value) {
    return number(value) && !CFNumberIsFloatType((__bridge CFNumberRef)value);
}
bool integer(id value,int expected) {
    return integerNumber(value) && [value longLongValue]==expected;
}
bool coordinate(id value,double &out) {
    if (!number(value)) return false;
    out=[value doubleValue];
    return std::isfinite(out) && !std::signbit(out) && out<=1;
}

bool label(id name) {
    if (![name isKindOfClass:NSString.class] || ![name length] || [name length]>128) return false;
    return [name stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet].length &&
           [name rangeOfCharacterFromSet:NSCharacterSet.controlCharacterSet].location==NSNotFound &&
           [name rangeOfCharacterFromSet:NSCharacterSet.newlineCharacterSet].location==NSNotFound;
}

URDecoded input(NSDictionary *e) {
    if (![e isKindOfClass:NSDictionary.class]) return {};
    id type=e[@"type"];
    if ([@"reset" isEqual:type] && e.count==1) return {URWireKind::input,URAction::reset};
    if ([@"key" isEqual:type] && e.count==3 && flag(e[@"down"])) {
        const auto action=[e[@"down"] boolValue] ? URAction::keyDown : URAction::keyUp;
        for (const auto &item:keys)
            if ([item.code isEqual:e[@"code"]]) return {URWireKind::input,action,item.number};
        return {};
    }
    double x,y;
    if (!coordinate(e[@"x"],x) || !coordinate(e[@"y"],y)) return {};
    if ([@"move" isEqual:type] && e.count==3) return {URWireKind::input,URAction::move,0,x,y};
    if ([@"button" isEqual:type] && e.count==5 && integer(e[@"button"],0) && flag(e[@"down"]))
        return {URWireKind::input,[e[@"down"] boolValue] ? URAction::press : URAction::release,0,x,y};
    return {};
}
}

bool URLoginKey(uint32_t macKeyCode) {
    for (const auto &item:keys) if (item.number==macKeyCode) return true;
    return false;
}

URDecoded URDecodeLine(NSData *line) {
    @autoreleasepool {
        const auto members=memberCount(line);
        if (!members) return {};
        NSDictionary *root=[NSJSONSerialization JSONObjectWithData:line options:0 error:nil];
        if (![root isKindOfClass:NSDictionary.class] || members!=parsedCount(root)) return {};
        id type=root[@"type"];
        if (root.count==1) {
            if ([@"ping" isEqual:type]) return {URWireKind::ping};
            if ([@"pong" isEqual:type]) return {URWireKind::pong};
            if ([@"bye" isEqual:type]) return {URWireKind::bye};
            return {};
        }
        if ([@"hello" isEqual:type]) {
            const bool display=flag(root[@"independentDisplay"],true);
            if (root.count!=(display?7:6) || !label(root[@"name"]) ||
                (![@"darwin" isEqual:root[@"platform"]] && ![@"win32" isEqual:root[@"platform"]]) ||
                !flag(root[@"known"],true) ||
                ![@"uni-remote/video-2" isEqual:root[@"video"]] || !flag(root[@"lockScreen"],true))
                return {};
            return {.kind=URWireKind::hello,.windowsController=[@"win32" isEqual:root[@"platform"]]==YES,
                    .independentDisplay=display};
        }
        NSDictionary *payload=root[@"payload"];
        if (root.count!=2 || ![@"message" isEqual:type] || ![payload isKindOfClass:NSDictionary.class])
            return {};
        type=payload[@"type"];
        if (payload.count==2 && [@"wakeConfirmed" isEqual:type]) {
            NSString *token=payload[@"token"];
            if (![token isKindOfClass:NSString.class] || token.length!=36) return {};
            NSUUID *value=[[NSUUID alloc] initWithUUIDString:token];
            if (!value || ![value.UUIDString.lowercaseString isEqual:token]) return {};
            URDecoded result{URWireKind::wake};
            [value getUUIDBytes:result.wakeToken.data()];
            return result;
        }
        if ([@"start" isEqual:type]) {
            const bool create=flag(payload[@"loginDisplay"],true);
            id mode=payload[@"loginMode"];
            uint32_t selected=create?1:0;
            if (mode) {
                if (!create || !integerNumber(mode)) return {};
                const auto n=[mode longLongValue];
                if (n<1 || n>URLoginModeCount) return {};
                selected=static_cast<uint32_t>(n);
            }
            NSDictionary *q=payload[@"settings"];
            if (payload.count!=(mode?7:(create?6:5)) || !flag(payload[@"authentication"],true) ||
                !flag(payload[@"stats"],false) || ![@"metal" isEqual:payload[@"video"]] ||
                ![q isKindOfClass:NSDictionary.class] || q.count!=3 ||
                !integer(q[@"width"],1920) || !integer(q[@"height"],1080) || !integer(q[@"fps"],30))
                return {};
            return {.kind=URWireKind::start,.loginDisplay=create,.loginMode=selected};
        }
        if (payload.count==2 && [@"watching" isEqual:type] && flag(payload[@"loginControl"],true))
            return {URWireKind::watching};
        if (payload.count==1 && [@"consoleConfirmed" isEqual:type]) return {URWireKind::confirmed};
        if (payload.count==2 && [@"input" isEqual:type]) return input(payload[@"event"]);
        return {};
    }
}
