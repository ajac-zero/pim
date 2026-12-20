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
@end

@implementation PimWebPanel
- (BOOL)canBecomeKeyWindow { return YES; }
- (BOOL)canBecomeMainWindow { return NO; }
@end

static PimWebPanel *g_panel = nil;
static WKWebView *g_webview = nil;
static PimWebViewDelegate *g_nav_delegate = nil;
static __weak NSWindow *g_parent = nil;
static id g_move_obs = nil;
static id g_resize_obs = nil;
static id g_mini_obs = nil;
static id g_demini_obs = nil;

static BOOL g_visible = NO;
static NSRect g_last_local_rect = {0}; // top-left coords inside parent window contentView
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
    if (!NSEqualRects(g_webview.frame, g_panel.contentView.bounds)) {
        g_webview.frame = g_panel.contentView.bounds;
    }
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
        if (g_panel && g_visible) {
            pim_reposition_panel();
            [g_panel orderFront:nil];
        }
    }];
}

void pim_macos_webview_hide(int clear_content) {
    dispatch_async(dispatch_get_main_queue(), ^{
        g_visible = NO;
        if (g_panel != nil) {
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
    (void)er;
    NSString *urlStr = (url_cstr && url_cstr[0] != '\0') ? [NSString stringWithUTF8String:url_cstr] : nil;
    NSString *htmlStr = (html_cstr && html_cstr[0] != '\0') ? [NSString stringWithUTF8String:html_cstr] : nil;

    dispatch_async(dispatch_get_main_queue(), ^{
        if (!visible || w < 4.0 || h < 4.0) {
            g_visible = NO;
            if (g_panel != nil) {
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

        // Keep the floating PiP chat popup completely unobstructed:
        // - When PiP is tall (expanded), reserve space to the right of the WebView if PiP is on the right half.
        // - When PiP is minimized (pill at bottom), reserve a slim bottom strip only if it overlaps.
        double adjX = x, adjY = y, adjW = w, adjH = h;
        if (has_excl && ew > 0.0 && eh > 0.0) {
            if (eh > 80.0 && ex > x + w * 0.35) {
                double maxRight = ex - 8.0;
                if (maxRight > adjX + 200.0 && adjX + adjW > maxRight) {
                    adjW = maxRight - adjX;
                }
            } else if (ey > y + h * 0.5) {
                double maxBottom = ey - 8.0;
                if (maxBottom > adjY + 120.0 && adjY + adjH > maxBottom) {
                    adjH = maxBottom - adjY;
                }
            }
        }

        if (g_panel == nil) {
            g_panel = [[PimWebPanel alloc] initWithContentRect:NSMakeRect(0, 0, adjW, adjH)
                                                     styleMask:NSWindowStyleMaskBorderless
                                                       backing:NSBackingStoreBuffered
                                                         defer:NO];
            g_panel.opaque = NO;
            g_panel.backgroundColor = [NSColor clearColor];
            g_panel.hasShadow = NO;
            g_panel.releasedWhenClosed = NO;
            g_panel.contentView.wantsLayer = YES;
            g_panel.contentView.layer.cornerRadius = corner_r;
            g_panel.contentView.layer.masksToBounds = YES;

            WKWebViewConfiguration *cfg = [[WKWebViewConfiguration alloc] init];
            @try {
                [cfg.preferences setValue:@YES forKey:@"developerExtrasEnabled"];
            } @catch (NSException *ignored) {
                (void)ignored;
            }
            g_webview = [[WKWebView alloc] initWithFrame:g_panel.contentView.bounds configuration:cfg];
            g_webview.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
            g_nav_delegate = [[PimWebViewDelegate alloc] init];
            g_webview.navigationDelegate = g_nav_delegate;
            [g_panel.contentView addSubview:g_webview];
            pim_wv_log(@"created PimWebPanel + WKWebView");
        }

        if (g_parent != win) {
            if (g_parent != nil) {
                [g_parent removeChildWindow:g_panel];
            }
            g_parent = win;
            [win addChildWindow:g_panel ordered:NSWindowAbove];
            pim_attach_observers(win);
            pim_wv_log([NSString stringWithFormat:@"attached panel to parent window %@", win.title]);
        }

        g_visible = YES;
        g_last_local_rect = NSMakeRect(adjX, adjY, adjW, adjH);
        pim_reposition_panel();
        if (![g_panel isVisible] && ![win isMiniaturized]) {
            [g_panel orderFront:nil];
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

