#import <AppKit/AppKit.h>
#import <QuartzCore/QuartzCore.h>
#import <WebKit/WebKit.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static void pim_wv_log(NSString *msg) {
    FILE *f = fopen("/tmp/pim-webview.log", "a");
    if (!f) return;
    fprintf(f, "[%.3f] %s\n", [[NSDate date] timeIntervalSince1970], [msg UTF8String] ?: "");
    fclose(f);
}

@interface PimWebViewDelegate : NSObject <WKNavigationDelegate>
@end

@implementation PimWebViewDelegate

- (void)webView:(WKWebView *)webView didStartProvisionalNavigation:(WKNavigation *)navigation {
    (void)navigation;
    pim_wv_log([NSString stringWithFormat:@"didStart: %@", webView.URL.absoluteString]);
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
    (void)navigation;
    pim_wv_log([NSString stringWithFormat:@"didFinish: %@", webView.URL.absoluteString]);
}

- (void)webView:(WKWebView *)webView didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    (void)webView; (void)navigation;
    pim_wv_log([NSString stringWithFormat:@"didFailProvisional: %@", error.localizedDescription]);
}

- (void)webView:(WKWebView *)webView didFailNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    (void)webView; (void)navigation;
    pim_wv_log([NSString stringWithFormat:@"didFail: %@", error.localizedDescription]);
}

@end

@interface PimWebPanel : NSPanel
@property (nonatomic, assign) BOOL hasCutout;
@property (nonatomic, assign) NSRect cutoutRect; // panel contentView coords (bottom-up)
@property (nonatomic, assign) BOOL draggingInCutout;
@end

@implementation PimWebPanel

- (BOOL)canBecomeKeyWindow { return YES; }
- (BOOL)canBecomeMainWindow { return NO; }

- (void)pimForwardMouseEvent:(NSEvent *)event toParent:(NSWindow *)parent {
    NSPoint screenPt = [self convertPointToScreen:event.locationInWindow];
    NSPoint parentPt = [parent convertPointFromScreen:screenPt];

    if (event.type == NSEventTypeScrollWheel) {
        NSEvent *moveEv = [NSEvent mouseEventWithType:NSEventTypeMouseMoved
                                             location:parentPt
                                        modifierFlags:event.modifierFlags
                                            timestamp:event.timestamp
                                         windowNumber:parent.windowNumber
                                              context:nil
                                          eventNumber:0
                                           clickCount:0
                                             pressure:0.0];
        if (moveEv) {
            [parent sendEvent:moveEv];
        }
        [parent.contentView scrollWheel:event];
        return;
    }

    NSEvent *retargeted = [NSEvent mouseEventWithType:event.type
                                             location:parentPt
                                        modifierFlags:event.modifierFlags
                                            timestamp:event.timestamp
                                         windowNumber:parent.windowNumber
                                              context:nil
                                          eventNumber:event.eventNumber
                                           clickCount:event.clickCount
                                             pressure:event.pressure];
    if (retargeted) {
        [parent sendEvent:retargeted];
    }
}

- (void)sendEvent:(NSEvent *)event {
    NSEventType t = event.type;
    BOOL isPointer = (
        t == NSEventTypeLeftMouseDown ||
        t == NSEventTypeLeftMouseDragged ||
        t == NSEventTypeLeftMouseUp ||
        t == NSEventTypeRightMouseDown ||
        t == NSEventTypeRightMouseDragged ||
        t == NSEventTypeRightMouseUp ||
        t == NSEventTypeOtherMouseDown ||
        t == NSEventTypeOtherMouseDragged ||
        t == NSEventTypeOtherMouseUp ||
        t == NSEventTypeMouseMoved ||
        t == NSEventTypeScrollWheel
    );

    if (isPointer) {
        BOOL inCutout = self.hasCutout && NSPointInRect(event.locationInWindow, self.cutoutRect);
        if (self.draggingInCutout || inCutout) {
            if (t == NSEventTypeLeftMouseDown) {
                self.draggingInCutout = YES;
            } else if (t == NSEventTypeLeftMouseUp) {
                self.draggingInCutout = NO;
            }
            NSWindow *parent = self.parentWindow;
            if (parent) {
                if (t == NSEventTypeLeftMouseDown || t == NSEventTypeRightMouseDown) {
                    [parent makeKeyWindow];
                }
                [self pimForwardMouseEvent:event toParent:parent];
                if (self.parentWindow != parent) {
                    [parent addChildWindow:self ordered:NSWindowAbove];
                }
                return;
            }
        }
    }

    [super sendEvent:event];
}

@end

static PimWebPanel *g_panel = nil;
static NSView *g_mask_view = nil;
static WKWebView *g_webview = nil;
static PimWebViewDelegate *g_nav_delegate = nil;
static __weak NSWindow *g_parent = nil;
static id g_move_obs = nil;
static id g_resize_obs = nil;
static id g_mini_obs = nil;
static id g_demini_obs = nil;

static BOOL g_visible = NO;
static NSRect g_last_local_rect = {0}; // top-left coords inside parent window contentView
static BOOL g_has_excl = NO;
static NSRect g_last_excl_local = {0}; // top-left coords inside parent window contentView
static CGFloat g_last_excl_radius = 14.0;
static NSString *g_loaded_url = nil;
static NSString *g_loaded_html = nil;
static uint64_t g_loaded_seq = 0;

static NSWindow *pim_find_host_window(void) {
    NSWindow *mainWin = [NSApp mainWindow];
    if (mainWin && mainWin != g_panel && mainWin.contentView) {
        return mainWin;
    }
    NSWindow *keyWin = [NSApp keyWindow];
    if (keyWin && keyWin != g_panel && keyWin.contentView) {
        return keyWin;
    }
    for (NSWindow *win in [NSApp windows]) {
        if (win != g_panel && win.contentView && (win.styleMask & NSWindowStyleMaskTitled)) {
            return win;
        }
    }
    for (NSWindow *win in [NSApp windows]) {
        if (win != g_panel && win.contentView) {
            return win;
        }
    }
    return nil;
}

static void pim_update_cutout_mask(void) {
    if (!g_panel || !g_mask_view || !g_mask_view.layer) return;
    NSRect bounds = g_mask_view.bounds;
    CGFloat w = bounds.size.width;
    CGFloat h = bounds.size.height;

    if (!g_has_excl || g_last_excl_local.size.width < 1.0 || g_last_excl_local.size.height < 1.0) {
        g_panel.hasCutout = NO;
        g_panel.cutoutRect = NSZeroRect;
        g_mask_view.layer.mask = nil;
        [g_panel invalidateShadow];
        return;
    }

    CGFloat rx = g_last_excl_local.origin.x - g_last_local_rect.origin.x;
    CGFloat ryTop = g_last_excl_local.origin.y - g_last_local_rect.origin.y;
    CGFloat ew = g_last_excl_local.size.width;
    CGFloat eh = g_last_excl_local.size.height;
    CGFloat ryBottom = h - (ryTop + eh);

    NSRect cutout = NSMakeRect(rx, ryBottom, ew, eh);
    g_panel.hasCutout = YES;
    g_panel.cutoutRect = cutout;

    CGMutablePathRef path = CGPathCreateMutable();
    CGPathAddRect(path, NULL, CGRectMake(0, 0, w, h));

    CGFloat r = g_last_excl_radius;
    CGFloat maxR = MIN(ew, eh) * 0.5;
    if (r > maxR) r = maxR;
    if (r < 0.0) r = 0.0;
    if (r > 0.5) {
        CGPathAddRoundedRect(path, NULL, NSRectToCGRect(cutout), r, r);
    } else {
        CGPathAddRect(path, NULL, NSRectToCGRect(cutout));
    }

    CAShapeLayer *mask = (CAShapeLayer *)g_mask_view.layer.mask;
    if (![mask isKindOfClass:[CAShapeLayer class]]) {
        mask = [CAShapeLayer layer];
        mask.fillRule = kCAFillRuleEvenOdd;
        g_mask_view.layer.mask = mask;
    }
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    mask.frame = bounds;
    mask.path = path;
    [CATransaction commit];
    CGPathRelease(path);
    [g_panel invalidateShadow];
}

static void pim_reposition_panel(void) {
    if (!g_panel || !g_parent || !g_visible) return;
    NSView *cv = g_parent.contentView;
    if (!cv) return;

    CGFloat cvH = cv.bounds.size.height;
    CGFloat x = g_last_local_rect.origin.x;
    CGFloat y = g_last_local_rect.origin.y;
    CGFloat w = g_last_local_rect.size.width;
    CGFloat h = g_last_local_rect.size.height;

    CGFloat nsY = cv.isFlipped ? y : (cvH - y - h);
    NSRect inWin = [cv convertRect:NSMakeRect(x, nsY, w, h) toView:nil];
    NSRect inScreen = [g_parent convertRectToScreen:inWin];
    if (!NSEqualRects(g_panel.frame, inScreen)) {
        [g_panel setFrame:inScreen display:YES];
    }
    if (g_mask_view && !NSEqualRects(g_mask_view.frame, g_panel.contentView.bounds)) {
        g_mask_view.frame = g_panel.contentView.bounds;
    }
    if (g_webview && g_mask_view && !NSEqualRects(g_webview.frame, g_mask_view.bounds)) {
        g_webview.frame = g_mask_view.bounds;
    }
    pim_update_cutout_mask();
}

static void pim_attach_observers(NSWindow *parent) {
    NSNotificationCenter *nc = [NSNotificationCenter defaultCenter];
    if (g_move_obs) { [nc removeObserver:g_move_obs]; g_move_obs = nil; }
    if (g_resize_obs) { [nc removeObserver:g_resize_obs]; g_resize_obs = nil; }
    if (g_mini_obs) { [nc removeObserver:g_mini_obs]; g_mini_obs = nil; }
    if (g_demini_obs) { [nc removeObserver:g_demini_obs]; g_demini_obs = nil; }

    g_move_obs = [nc addObserverForName:NSWindowDidMoveNotification object:parent queue:[NSOperationQueue mainQueue] usingBlock:^(NSNotification *n) {
        (void)n;
        pim_reposition_panel();
    }];
    g_resize_obs = [nc addObserverForName:NSWindowDidResizeNotification object:parent queue:[NSOperationQueue mainQueue] usingBlock:^(NSNotification *n) {
        (void)n;
        pim_reposition_panel();
    }];
    g_mini_obs = [nc addObserverForName:NSWindowDidMiniaturizeNotification object:parent queue:[NSOperationQueue mainQueue] usingBlock:^(NSNotification *n) {
        (void)n;
        if (g_panel) [g_panel orderOut:nil];
    }];
    g_demini_obs = [nc addObserverForName:NSWindowDidDeminiaturizeNotification object:parent queue:[NSOperationQueue mainQueue] usingBlock:^(NSNotification *n) {
        (void)n;
        if (g_panel && g_visible && g_parent) {
            pim_reposition_panel();
            if (g_panel.parentWindow != g_parent) {
                [g_parent addChildWindow:g_panel ordered:NSWindowAbove];
            }
            [g_panel orderWindow:NSWindowAbove relativeTo:g_parent.windowNumber];
        }
    }];
}

void pim_macos_webview_hide(int clear_content) {
    dispatch_async(dispatch_get_main_queue(), ^{
        g_visible = NO;
        if (g_panel != nil) {
            g_panel.draggingInCutout = NO;
            [g_panel orderOut:nil];
        }
        if (clear_content && g_webview != nil) {
            if (g_loaded_url != nil || g_loaded_html != nil) {
                g_loaded_url = nil;
                g_loaded_html = nil;
                [g_webview loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:@"about:blank"]]];
            }
        }
    });
}

void pim_macos_webview_sync(
    int visible,
    double x,
    double y,
    double w,
    double h,
    double corner_r,
    int has_excl,
    double ex,
    double ey,
    double ew,
    double eh,
    double er,
    const char *url_cstr,
    const char *html_cstr,
    uint64_t reload_seq
) {
    NSString *urlStr = (url_cstr && url_cstr[0] != '\0') ? [NSString stringWithUTF8String:url_cstr] : nil;
    NSString *htmlStr = (html_cstr && html_cstr[0] != '\0') ? [NSString stringWithUTF8String:html_cstr] : nil;

    dispatch_async(dispatch_get_main_queue(), ^{
        if (!visible || w < 4.0 || h < 4.0) {
            g_visible = NO;
            if (g_panel != nil) {
                g_panel.draggingInCutout = NO;
                [g_panel orderOut:nil];
            }
            if (urlStr == nil && htmlStr == nil && g_webview != nil && (g_loaded_url != nil || g_loaded_html != nil)) {
                g_loaded_url = nil;
                g_loaded_html = nil;
                [g_webview loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:@"about:blank"]]];
            }
            return;
        }

        NSWindow *win = pim_find_host_window();
        if (win == nil || win.contentView == nil) {
            pim_wv_log(@"sync: no host window found");
            return;
        }

        if (g_panel == nil) {
            g_panel = [[PimWebPanel alloc] initWithContentRect:NSMakeRect(0, 0, w, h)
                                                     styleMask:NSWindowStyleMaskBorderless
                                                       backing:NSBackingStoreBuffered
                                                         defer:NO];
            g_panel.opaque = NO;
            g_panel.backgroundColor = [NSColor clearColor];
            g_panel.hasShadow = NO;
            g_panel.releasedWhenClosed = NO;
            g_panel.hidesOnDeactivate = NO;
            g_panel.acceptsMouseMovedEvents = YES;
            g_panel.contentView.wantsLayer = YES;
            g_panel.contentView.layer.cornerRadius = corner_r;
            g_panel.contentView.layer.masksToBounds = YES;

            WKWebViewConfiguration *cfg = [[WKWebViewConfiguration alloc] init];
            @try {
                [cfg.preferences setValue:@YES forKey:@"developerExtrasEnabled"];
            } @catch (NSException *ignored) {
                (void)ignored;
            }
            g_mask_view = [[NSView alloc] initWithFrame:g_panel.contentView.bounds];
            g_mask_view.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
            g_mask_view.wantsLayer = YES;
            [g_panel.contentView addSubview:g_mask_view];
            g_webview = [[WKWebView alloc] initWithFrame:g_mask_view.bounds configuration:cfg];
            g_webview.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
            @try {
                [g_webview setValue:@NO forKey:@"drawsBackground"];
            } @catch (NSException *ignored) {
                (void)ignored;
            }
            g_nav_delegate = [[PimWebViewDelegate alloc] init];
            g_webview.navigationDelegate = g_nav_delegate;
            [g_mask_view addSubview:g_webview];
            pim_wv_log(@"created PimWebPanel + WKWebView (full-canvas + PiP cutout)");
        }

        if (g_parent != win) {
            if (g_parent != nil && g_panel.parentWindow == g_parent) {
                [g_parent removeChildWindow:g_panel];
            }
            g_parent = win;
            pim_attach_observers(win);
            pim_wv_log([NSString stringWithFormat:@"attached panel to parent window %@", win.title]);
        }
        if (g_panel.parentWindow != win && ![win isMiniaturized]) {
            [win addChildWindow:g_panel ordered:NSWindowAbove];
        }

        g_visible = YES;
        g_last_local_rect = NSMakeRect(x, y, w, h);
        g_has_excl = (has_excl != 0 && ew > 1.0 && eh > 1.0);
        g_last_excl_local = g_has_excl ? NSMakeRect(ex, ey, ew, eh) : NSZeroRect;
        g_last_excl_radius = (CGFloat)er;
        pim_reposition_panel();
        if (![win isMiniaturized]) {
            if (g_panel.parentWindow != win) {
                [win addChildWindow:g_panel ordered:NSWindowAbove];
            }
            if (![g_panel isVisible]) {
                [g_panel orderWindow:NSWindowAbove relativeTo:win.windowNumber];
            }
        }

        BOOL seqChanged = (reload_seq != g_loaded_seq);
        if (urlStr != nil) {
            if (seqChanged || g_loaded_url == nil || ![g_loaded_url isEqualToString:urlStr]) {
                g_loaded_url = [urlStr copy];
                g_loaded_html = nil;
                g_loaded_seq = reload_seq;
                pim_wv_log([NSString stringWithFormat:@"loadURL: %@", urlStr]);
                NSURL *nsUrl = [NSURL URLWithString:urlStr];
                if (nsUrl != nil) {
                    [g_webview loadRequest:[NSURLRequest requestWithURL:nsUrl]];
                }
            }
        } else if (htmlStr != nil) {
            if (seqChanged || g_loaded_html == nil || ![g_loaded_html isEqualToString:htmlStr]) {
                g_loaded_html = [htmlStr copy];
                g_loaded_url = nil;
                g_loaded_seq = reload_seq;
                pim_wv_log([NSString stringWithFormat:@"loadHTML len=%lu", (unsigned long)htmlStr.length]);
                [g_webview loadHTMLString:htmlStr baseURL:nil];
            }
        }
    });
}
