#include "Wire.h"
#include <cassert>
#include <cstdio>
#include <initializer_list>

namespace {
using Kind=URWireKind;
using Action=URAction;

URDecoded decode(NSString *json) {
    return URDecodeLine([json dataUsingEncoding:NSUTF8StringEncoding]);
}
URDecoded packet(NSDictionary *object) {
    return URDecodeLine([NSJSONSerialization dataWithJSONObject:object options:0 error:nil]);
}
URDecoded message(NSDictionary *payload) {
    return packet(@{@"type":@"message",@"payload":payload});
}
URDecoded input(NSDictionary *event) {
    return message(@{@"type":@"input",@"event":event});
}
NSDictionary *edit(NSDictionary *obj,NSString *name,id value) {
    NSMutableDictionary *result=[obj mutableCopy];
    result[name]=value;
    return result;
}

void checkEnvelopes() {
    assert(URDecodeLine(nil).kind==Kind::invalid);
    NSString *ping=@"{\"type\":\"ping\"}";
    assert(decode(ping).kind==Kind::ping);
    assert(decode(@"{\"type\":\"pong\"}").kind==Kind::pong);
    assert(decode(@"{\"type\":\"bye\"}").kind==Kind::bye);
    NSDictionary *watching=@{@"type":@"watching",@"loginControl":@YES};
    assert(message(watching).kind==Kind::watching);
    assert(message(@{@"type":@"watching"}).kind==Kind::invalid);
    for (id bad in @[@NO,@0,@1,@"true",NSNull.null])
        assert(message(edit(watching,@"loginControl",bad)).kind==Kind::invalid);
    assert(message(edit(watching,@"extra",@YES)).kind==Kind::invalid);
    assert(message(@{@"type":@"consoleConfirmed"}).kind==Kind::confirmed);
    for (NSString *t in @[@"bye",@"ping",@"pong",@"approve",@"pair",@"confirmed",@"consoleReady",
                         @"hostStats",@"failure",@"signal",@"videoReady",@"reset"])
        assert(message(@{@"type":t}).kind==Kind::invalid);
    for (NSString *s in @[@"", @"null",@"{}",@"[]",@"{\"type\":\"ping\",}",@"{\"type\":true}",
         @"{\"type\":\"ping\",\"extra\":null}",@"{\"type\":\"ping\"}\r",@"{\"type\":\"ping\"}\n",
         @"{\"type\":\"ping\",\"type\":\"pong\"}",@"{\"ty\\u0070e\":\"bye\",\"type\":\"ping\"}",
         @"{\"type\":\"message\",\"payload\":{\"type\":\"watching\",\"type\":\"watching\",\"loginControl\":true}}",
         @"{\"type\":\"message\",\"payload\":{\"type\":\"watching\",\"loginControl\":true,\"loginControl\":true}}",
         @"{\"type\":\"message\",\"payload\":{\"type\":\"watching\",\"loginControl\":true},\"loginRequired\":true}",
         @"{\"type\":\"message\",\"payload\":[]}",@"{\"type\":\"message\",\"payload\":null}",
         @"{\"type\":\"ping\"}{\"type\":\"ping\"}",@"{\"type\":\"ping\"/* comment */}",
         @"{\"type\":\"ping\", \"a\":{\"b\":{\"c\":{}}}}"])
        assert(decode(s).kind==Kind::invalid);
    NSString *full=[ping stringByPaddingToLength:4096 withString:@" " startingAtIndex:0];
    assert(decode(full).kind==Kind::ping);
    assert(decode([full stringByAppendingString:@" "]).kind==Kind::invalid);
    assert(URDecodeLine([ping dataUsingEncoding:NSUTF16StringEncoding]).kind==Kind::invalid);
    for (NSUInteger i=0; i<ping.length; ++i)
        assert(decode([ping substringToIndex:i]).kind==Kind::invalid);
    const unsigned char bad[]={0xff,'{','}'};
    assert(URDecodeLine([NSData dataWithBytes:bad length:sizeof bad]).kind==Kind::invalid);
}

void checkHello() {
    NSDictionary *hello=@{@"type":@"hello",@"name":@"测试机 · 🖥",@"platform":@"darwin",
        @"known":@YES,@"video":@"uni-remote/video-2",@"lockScreen":@YES};
    assert(packet(hello).kind==Kind::hello && !packet(hello).independentDisplay);
    auto d=packet(edit(hello,@"independentDisplay",@YES));
    assert(d.kind==Kind::hello && d.independentDisplay && !d.loginDisplay);
    for (NSString *field in hello) assert(packet(edit(hello,field,nil)).kind==Kind::invalid);
    for (NSString *k in @[@"known",@"lockScreen",@"independentDisplay"])
        for (id v in @[@NO,@0,@1,@"true",NSNull.null])
            assert(packet(edit(hello,k,v)).kind==Kind::invalid);
    for (NSString *k in @[@"loginRequired",@"loginDisplay",@"loginMode",@"near4k",@"code",@"peer"])
        assert(packet(edit(hello,k,@YES)).kind==Kind::invalid);
    for (id v in @[@YES,@NO,@1,NSNull.null])
        assert(packet(edit(edit(hello,@"independentDisplay",@YES),@"near4k",v)).kind==Kind::invalid);
    for (NSString *bad in @[@"", @" ", @"\t",@"a\nb",@"A\u2028B",@"A\u2029B",@"a\u202eb",
                             [@"a" stringByPaddingToLength:129 withString:@"b" startingAtIndex:0]])
        assert(packet(edit(hello,@"name",bad)).kind==Kind::invalid);
    assert(packet(edit(hello,@"name",@"  \\\"{},:[]  ")).kind==Kind::hello);
    for (NSString *s in @[@"\\u0000",@"\\uD800",@"\\uDC00",@"\\uFEFF",@"\\u2066"]) {
        NSString *json=[NSString stringWithFormat:@"{\"type\":\"hello\",\"name\":\"a%@b\",\"platform\":\"darwin\","
                        "\"known\":true,\"video\":\"uni-remote/video-2\",\"lockScreen\":true}",s];
        assert(decode(json).kind==Kind::invalid);
    }
    auto windows=packet(edit(hello,@"platform",@"win32"));
    assert(windows.kind==Kind::hello && windows.windowsController && !packet(hello).windowsController);
    assert(packet(edit(hello,@"platform",@"unknown")).kind==Kind::invalid);
    assert(packet(edit(hello,@"video",@"uni-remote/video-3")).kind==Kind::invalid);
}

void checkStart() {
    NSDictionary *settings=@{@"width":@1920,@"height":@1080,@"fps":@30};
    NSDictionary *start=@{@"type":@"start",@"settings":settings,@"stats":@NO,
                          @"authentication":@YES,@"video":@"metal"};
    const auto normal=message(start);
    assert(normal.kind==Kind::start && !normal.loginDisplay && normal.loginMode==0);
    NSDictionary *optIn=edit(start,@"loginDisplay",@YES);
    const auto legacy=message(optIn);
    assert(legacy.kind==Kind::start && legacy.loginDisplay && !legacy.independentDisplay && legacy.loginMode==1);
    constexpr URLoginDisplayMode expected[]={
        {1920,1080,60},{1920,1080,120},{2560,1600,60},{2560,1600,120},
        {3024,1964,60},{3024,1964,120},{3840,2160,60},{3840,2160,120},
        {3520,1980,60},{3520,1980,120}
    };
    static_assert(URLoginModeCount==std::size(expected));
    for (uint32_t mode:{0u,11u,UINT32_MAX}) {
        const auto size=URLoginDisplayForMode(mode);
        assert(!size.width && !size.height && !size.hz);
    }
    for (uint32_t mode=1;mode<=URLoginModeCount;++mode) {
        NSDictionary *request=edit(optIn,@"loginMode",@(mode));
        const auto d=message(request);
        assert(d.kind==Kind::start && d.loginDisplay && d.loginMode==mode);
        const auto size=URLoginDisplayForMode(d.loginMode);
        const auto &want=expected[mode-1];
        assert(size.width==want.width && size.height==want.height && size.hz==want.hz);
        assert(message(edit(start,@"loginMode",@(mode))).kind==Kind::invalid);
        for (id bad in @[@NO,@0,@1,NSNull.null,@"true"])
            assert(message(edit(request,@"loginDisplay",bad)).kind==Kind::invalid);
        assert(message(edit(request,@"authentication",@NO)).kind==Kind::invalid);
        assert(message(edit(request,@"stats",@YES)).kind==Kind::invalid);
        assert(message(edit(request,@"settings",edit(settings,@"fps",@(want.hz)))).kind==Kind::invalid);
        assert(message(edit(request,@"settings",edit(settings,@"width",@3520))).kind==Kind::invalid);
        assert(message(edit(request,@"settings",edit(settings,@"height",@1980))).kind==Kind::invalid);
        assert(message(edit(request,@"near4k",@YES)).kind==Kind::invalid);
        assert(message(edit(request,@"extra",@YES)).kind==Kind::invalid);
    }
    for (id bad in @[@0,@-1,@11,@1.5,@9.5,@4294967297LL,@4294967306LL,@YES,@NO,@"1",@"10",NSNull.null,@[@1],@{@"id":@1}])
        assert(message(edit(optIn,@"loginMode",bad)).kind==Kind::invalid);
    assert(message(edit(optIn,@"settings",edit(settings,@"loginMode",@3))).kind==Kind::invalid);
    assert(message(@{@"type":@"watching",@"loginMode":@1}).kind==Kind::invalid);
    for (NSString *mode in @[@"1.0",@"1e0",@"9e0",@"10.0",@"18446744073709551617",
                             @"18446744073709551626",@"1,\"loginMode\":2",@"9,\"loginMode\":10"]) {
        NSString *json=[NSString stringWithFormat:@"{\"type\":\"message\",\"payload\":{\"type\":\"start\","
            "\"settings\":{\"width\":1920,\"height\":1080,\"fps\":30},\"stats\":false,"
            "\"authentication\":true,\"video\":\"metal\",\"loginDisplay\":true,\"loginMode\":%@}}",mode];
        assert(decode(json).kind==Kind::invalid);
    }
    for (NSString *field in start) assert(message(edit(start,field,nil)).kind==Kind::invalid);
    for (NSString *field in settings) {
        for (id v in @[@YES,@NO,@"30",@60,@0,NSNull.null])
            assert(message(edit(start,@"settings",edit(settings,field,v))).kind==Kind::invalid);
    }
    for (id v in @[@NO,@YES])
        assert(message(edit(start,@"settings",edit(settings,@"virtual",v))).kind==Kind::invalid);
    for (NSString *field in @[@"authentication",@"loginDisplay"])
        for (id v in @[@NO,@0,@1,NSNull.null]) assert(message(edit(start,field,v)).kind==Kind::invalid);
    for (id v in @[@YES,@0,@1,NSNull.null]) assert(message(edit(start,@"stats",v)).kind==Kind::invalid);
    assert(decode(@"{\"type\":\"message\",\"payload\":{\"type\":\"start\",\"settings\":{\"width\":1920,"
                  "\"height\":1080,\"fps\":30},\"stats\":false,\"authentication\":true,"
                  "\"loginDisplay\":true,\"video\":\"metal\"}}").loginDisplay);
    assert(message(edit(start,@"video",@"webrtc")).kind==Kind::invalid);
    assert(message(edit(start,@"extra",@NO)).kind==Kind::invalid);
    assert(decode(@"{\"type\":\"message\",\"payload\":{\"type\":\"start\",\"settings\":{\"width\":1920,"
                  "\"height\":1080,\"fps\":30,\"fps\":30},\"stats\":false,\"authentication\":true,"
                  "\"video\":\"metal\"}}").kind==Kind::invalid);
}

void checkActions() {
    auto reset=input(@{@"type":@"reset"});
    assert(reset.kind==Kind::input && reset.action==Action::reset && reset.key==0);
    NSDictionary *move=@{@"type":@"move",@"x":@0,@"y":@1};
    auto edge=input(move);
    assert(edge.action==Action::move && edge.x==0 && edge.y==1);
    NSDictionary *button=@{@"type":@"button",@"x":@0.25,@"y":@0.125,@"button":@0,@"down":@YES};
    auto press=input(button);
    assert(press.action==Action::press && press.x==0.25 && press.y==0.125);
    assert(input(edit(button,@"down",@NO)).action==Action::release);
    for (id v in @[@YES,@NO,@"0",@1,@2,@-1,NSNull.null])
        assert(input(edit(button,@"button",v)).kind==Kind::invalid);
    for (id v in @[@YES,@NO,@"1",@1.1,@-0.01,NSNull.null])
        for (NSString *k in @[@"x",@"y"]) assert(input(edit(move,k,v)).kind==Kind::invalid);
    assert(input(edit(move,@"type",@"wheel")).kind==Kind::invalid);
    assert(input(edit(move,@"mark",@1)).kind==Kind::invalid);
    assert(message(@{@"type":@"input",@"event":move,@"mark":@1}).kind==Kind::invalid);
    assert(decode(@"{\"type\":\"message\",\"payload\":{\"type\":\"input\",\"event\":"
                  "{\"type\":\"move\",\"x\":1e400,\"y\":0}}}").kind==Kind::invalid);
    NSDictionary *key=@{@"type":@"key",@"code":@"KeyA",@"down":@YES};
    for (id v in @[@0,@1,@"true",NSNull.null]) {
        assert(input(edit(button,@"down",v)).kind==Kind::invalid);
        assert(input(edit(key,@"down",v)).kind==Kind::invalid);
    }
    for (NSString *code in @[@"MetaLeft",@"ControlRight",@"AltLeft",@"CapsLock",@"Home",@"Insert",
         @"F1",@"F12",@"EscapeX",@"KeyAA",@"keyA",@"PageUp",@"Fn",@"",@"0"])
        assert(input(edit(key,@"code",code)).kind==Kind::invalid);
    assert(input(edit(key,@"code",@0)).kind==Kind::invalid);
    assert(input(edit(key,@"text",@"A")).kind==Kind::invalid);
    assert(input(edit(key,@"repeat",@YES)).kind==Kind::invalid);
    assert(input(edit(key,@"type",@"text")).kind==Kind::invalid);
    NSDictionary *samples=@{@"KeyA":@0,@"KeyF":@3,@"Digit0":@29,@"Backspace":@51,@"Tab":@48,
        @"ShiftLeft":@56,@"ShiftRight":@60,@"BracketLeft":@33,@"NumpadEnter":@76,@"ArrowUp":@126};
    for (NSString *code in samples) {
        auto down=edit(key,@"code",code);
        auto d=input(down),u=input(edit(down,@"down",@NO));
        assert(d.kind==Kind::input && d.action==Action::keyDown && u.action==Action::keyUp);
        assert(d.key==[samples[code] unsignedIntValue] && d.key==u.key && URLoginKey(d.key));
    }
    unsigned accepted=0;
    for (unsigned k=0; k<256; ++k) accepted+=URLoginKey(k);
    assert(accepted==76);
    for (auto n:{52u,54u,55u,57u,58u,59u,61u,62u,63u,114u,115u,116u,119u,121u,122u,UINT32_MAX})
        assert(!URLoginKey(n));
}
}

int main() {
    @autoreleasepool {
        checkEnvelopes();
        checkHello();
        checkStart();
        checkActions();
        puts("First-login wire checks passed (synthetic data only)");
    }
}
