#import <AppKit/AppKit.h>
#include "CursorMac.hpp"
#include <dlfcn.h>
#include <unordered_map>

namespace ur {
namespace {
struct CursorAPI {
    int (*seed)();
    bool (*visible)();
    int (*connection)();
    int (*size)(int, int *);
    int (*data)(int, uint8_t *, int *, int *, CGRect *, CGPoint *, int *, int *, int *);

    CursorAPI() {
        seed = reinterpret_cast<decltype(seed)>(dlsym(RTLD_DEFAULT, "CGSCurrentCursorSeed"));
        visible = reinterpret_cast<decltype(visible)>(dlsym(RTLD_DEFAULT, "CGCursorIsVisible"));
        connection = reinterpret_cast<decltype(connection)>(dlsym(RTLD_DEFAULT, "CGSMainConnectionID"));
        size = reinterpret_cast<decltype(size)>(dlsym(RTLD_DEFAULT, "CGSGetGlobalCursorDataSize"));
        data = reinterpret_cast<decltype(data)>(dlsym(RTLD_DEFAULT, "CGSGetGlobalCursorData"));
    }

    bool fallback(CursorSnapshot &s) const {
        if (!connection || !size || !data) return false;
        int conn = connection(), n = 0, pitch = 0, depth = 0, components = 0, bits = 0;
        if (size(conn, &n) || n <= 0 || n > 4*1024*1024) return false;
        std::vector<uint8_t> buf(n);
        CGRect rect{};
        CGPoint hot{};
        if (data(conn, buf.data(), &n, &pitch, &rect, &hot, &depth, &components, &bits) ||
            size_t(n) > buf.size() || pitch <= 0 || depth != 32 || components != 4 || bits != 8 ||
            !(rect.size.width > 0 && rect.size.width <= 1024 && rect.size.height > 0 && rect.size.height <= 1024) ||
            !std::isfinite(hot.x) || !std::isfinite(hot.y)) return false;
        s.hotX = hot.x; s.hotY = hot.y;
        if (!decodeCursor(s, CursorFormat::Color, buf.data(), n, unsigned(rect.size.width),
                          unsigned(rect.size.height), pitch)) return false;
        straightenCursor(s.rgba, false);
        return true;
    }
};

bool render(NSCursor *cursor, CursorSnapshot &s, int density = 2) {
    NSImage *image = cursor.image;
    const NSSize size = image.size;
    const NSPoint hot = cursor.hotSpot;
    if (!(size.width > 0 && size.width <= 1024 && size.height > 0 && size.height <= 1024) ||
        !std::isfinite(hot.x) || !std::isfinite(hot.y)) return false;
    CGImageRef cg = nullptr;
    for (NSImageRep *rep in image.representations) {
        if (rep.pixelsWide == std::lround(size.width*density) && rep.pixelsHigh == std::lround(size.height*density)) {
            cg = [rep CGImageForProposedRect:nullptr context:nil hints:nil];
            if (cg) { s.scale = float(density); break; }
        }
    }
    if (!cg) cg = [image CGImageForProposedRect:nullptr context:nil hints:nil];
    if (!cg) return false;
    s.width = uint16_t(std::max(1L, std::lround(size.width*s.scale)));
    s.height = uint16_t(std::max(1L, std::lround(size.height*s.scale)));
    s.hotX = hot.x*s.scale; s.hotY = hot.y*s.scale;
    s.rgba.resize(s.width*s.height*4);
    auto space = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    auto ctx = CGBitmapContextCreate(s.rgba.data(), s.width, s.height, 8, s.width*4, space,
        uint32_t(kCGImageAlphaPremultipliedLast) | uint32_t(kCGBitmapByteOrder32Big));
    CGColorSpaceRelease(space);
    if (!ctx) return false;
    CGContextDrawImage(ctx, CGRectMake(0, 0, s.width, s.height), cg);
    CGContextRelease(ctx);
    straightenCursor(s.rgba, false);
    return true;
}

using Code = CursorStd;
struct Standards {
    uint64_t generation = 1;
    std::unordered_map<uint64_t, Code> table;
    id observer = nil;
    Standards() {
        observer = [NSWorkspace.sharedWorkspace.notificationCenter
            addObserverForName:NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification
            object:nil queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *) {
                this->table.clear();
                ++this->generation;
            }];
    }
    ~Standards() {
        if (observer) {
            [NSWorkspace.sharedWorkspace.notificationCenter removeObserver:observer];
            observer = nil;
        }
    }
    void add(NSCursor *cursor, Code code) {
        // The global-data API returns the 1x representation, even on Retina.
        for (int density : {2, 1}) {
            CursorSnapshot s;
            if (!render(cursor, s, density)) break;
            finishCursor(s);
            table.emplace(s.hash, code);
            if (s.scale == 1) break;
        }
    }
    void build() {
        add(NSCursor.arrowCursor, Code::Arrow);
        add(NSCursor.IBeamCursor, Code::Text);
        add(NSCursor.IBeamCursorForVerticalLayout, Code::VerticalText);
        add(NSCursor.pointingHandCursor, Code::Pointer);
        add(NSCursor.crosshairCursor, Code::Crosshair);
        add(NSCursor.openHandCursor, Code::Grab);
        add(NSCursor.closedHandCursor, Code::Grabbing);
        add(NSCursor.operationNotAllowedCursor, Code::Forbidden);
        add(NSCursor.dragCopyCursor, Code::Copy);
        add(NSCursor.dragLinkCursor, Code::Alias);
        add(NSCursor.contextualMenuCursor, Code::ContextMenu);
        add(NSCursor.resizeLeftRightCursor, Code::EW);
        add(NSCursor.resizeUpDownCursor, Code::NS);
        add(NSCursor.resizeLeftCursor, Code::West);
        add(NSCursor.resizeRightCursor, Code::East);
        add(NSCursor.resizeUpCursor, Code::North);
        add(NSCursor.resizeDownCursor, Code::South);
        if (@available(macOS 15.0, *)) {
            add(NSCursor.columnResizeCursor, Code::Column);
            add(NSCursor.rowResizeCursor, Code::Row);
            add(NSCursor.zoomInCursor, Code::ZoomIn);
            add(NSCursor.zoomOutCursor, Code::ZoomOut);
            const auto frame = [&](NSCursorFrameResizePosition pos, Code both, Code in, Code out) {
                add([NSCursor frameResizeCursorFromPosition:pos inDirections:NSCursorFrameResizeDirectionsAll], both);
                add([NSCursor frameResizeCursorFromPosition:pos inDirections:NSCursorFrameResizeDirectionsInward], in);
                add([NSCursor frameResizeCursorFromPosition:pos inDirections:NSCursorFrameResizeDirectionsOutward], out);
            };
            frame(NSCursorFrameResizePositionTop, Code::NS, Code::South, Code::North);
            frame(NSCursorFrameResizePositionBottom, Code::NS, Code::North, Code::South);
            frame(NSCursorFrameResizePositionLeft, Code::EW, Code::East, Code::West);
            frame(NSCursorFrameResizePositionRight, Code::EW, Code::West, Code::East);
            for (auto p : {NSCursorFrameResizePositionTopLeft, NSCursorFrameResizePositionBottomRight})
                frame(p, Code::NWSE, Code::NWSE, Code::NWSE);
            for (auto p : {NSCursorFrameResizePositionTopRight, NSCursorFrameResizePositionBottomLeft})
                frame(p, Code::NESW, Code::NESW, Code::NESW);
        }
    }
};
} // namespace

int CursorMac::poll(uint64_t *seq, int32_t *meta, uint64_t *hash, uint8_t *rgba, int capacity) {
    static const CursorAPI api;
    static Standards standards;
    const int nextSeed = api.seed ? api.seed() : 0;
    const bool show = visibility(!api.visible || api.visible(), nextSeed != seed);
    if (current.seq && api.seed && nextSeed == seed && current.visible == show &&
        generation == standards.generation)
        return copyCursor(current, seq, meta, hash, rgba, capacity);

    @autoreleasepool {
        CursorSnapshot next;
        next.visible = show;
        if (show) {
            if (!render(NSCursor.currentSystemCursor, next) && !api.fallback(next)) return -1;
            finishCursor(next);
            if (standards.table.empty()) standards.build();
            auto found = standards.table.find(next.hash);
            if (found != standards.table.end()) {
                next.stdCode = found->second;
                next.rgba.clear();
            }
        }
        seed = nextSeed;
        generation = standards.generation;
        if (!current.seq || current.visible != show || next.hash != current.hash ||
            next.stdCode != current.stdCode || next.scale != current.scale) {
            next.seq = current.seq+1;
            current = std::move(next);
        }
        return copyCursor(current, seq, meta, hash, rgba, capacity);
    }
}
} // namespace ur
