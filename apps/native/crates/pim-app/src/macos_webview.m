#import <AppKit/AppKit.h>
#import <QuartzCore/QuartzCore.h>
#import <WebKit/WebKit.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

@interface PimWebView : WKWebView
@property (nonatomic) NSRect excludedRect;
@property (nonatomic) CGFloat excludedRadius;
@property (nonatomic) CGFloat cardCornerRadius;
@end

@implementation PimWebView

- (NSView *)hitTest:(NSPoint)point {
    if (!NSIsEmptyRect(self.excludedRect) && self.superview != nil) {
        NSPoint local = [self convertPoint:point fromView:self.superview];
        if (NSPointInRect(local, self.excludedRect)) {
            return nil;
        }
    }
    return [super hitTest:point];
}

- (void)pimUpdateMask {
    self.wantsLayer = YES;
    NSRect bounds = self.bounds;
    if (bounds.size.width <= 0.0 || bounds.size.height <= 0.0) {
        self.layer.mask = nil;
        return;
    }

    CGMutablePathRef path = CGPathCreateMutable();
    CGFloat cr = self.cardCornerRadius;
    if (cr > 0.0) {
        CGFloat x0 = CGRectGetMinX(bounds);
        CGFloat y0 = CGRectGetMinY(bounds);
        CGFloat x1 = CGRectGetMaxX(bounds);
        CGFloat y1 = CGRectGetMaxY(bounds);
        CGFloat r = MIN(cr, MIN(bounds.size.width * 0.5, bounds.size.height * 0.5));
        CGPathMoveToPoint(path, NULL, x0, y1);
        CGPathAddLineToPoint(path, NULL, x1, y1);
        CGPathAddLineToPoint(path, NULL, x1, y0 + r);
        CGPathAddArcToPoint(path, NULL, x1, y0, x1 - r, y0, r);
        CGPathAddLineToPoint(path, NULL, x0 + r, y0);
        CGPathAddArcToPoint(path, NULL, x0, y0, x0, y0 + r, r);
        CGPathCloseSubpath(path);
    } else {
        CGPathAddRect(path, NULL, bounds);
    }

    if (!NSIsEmptyRect(self.excludedRect)) {
        NSRect ex = NSIntersectionRect(bounds, self.excludedRect);
        if (!NSIsEmptyRect(ex)) {
            CGFloat er = MIN(self.excludedRadius, MIN(ex.size.width * 0.5, ex.size.height * 0.5));
            CGPathRef hole = CGPathCreateWithRoundedRect(ex, er, er, NULL);
            CGPathAddPath(path, NULL, hole);
            CGPathRelease(hole);
        }
    }

    CAShapeLayer *mask = [CAShapeLayer layer];
    mask.frame = bounds;
    mask.fillRule = kCAFillRuleEvenOdd;
    mask.path = path;
    CGPathRelease(path);
    self.layer.mask = mask;
}

- (void)setFrame:(NSRect)frame {
    [super setFrame:frame];
    [self pimUpdateMask];
}

@end

static PimWebView *g_webview = nil;
static NSString *g_loaded_url = nil;
static NSString *g_loaded_html = nil;
static uint64_t g_loaded_seq = 0;

static NSWindow *pim_find_host_window(void) {
    NSWindow *mainWin = [NSApp mainWindow];
    if (mainWin && mainWin.contentView) {
        return mainWin;
    }
    NSWindow *keyWin = [NSApp keyWindow];
    if (keyWin && keyWin.contentView) {
        return keyWin;
    }
    for (NSWindow *win in [NSApp windows]) {
        if (win.contentView && win.styleMask != NSWindowStyleMaskBorderless) {
            return win;
        }
    }
    for (NSWindow *win in [NSApp windows]) {
        if (win.contentView) {
            return win;
        }
    }
    return nil;
}

void pim_macos_webview_hide(int clear_content) {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (g_webview == nil) {
            return;
        }
        g_webview.hidden = YES;
        if (clear_content) {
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
            if (g_webview != nil) {
                g_webview.hidden = YES;
                if (urlStr == nil && htmlStr == nil && (g_loaded_url != nil || g_loaded_html != nil)) {
                    g_loaded_url = nil;
                    g_loaded_html = nil;
                    [g_webview loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:@"about:blank"]]];
                }
            }
            return;
        }

        NSWindow *win = pim_find_host_window();
        if (win == nil || win.contentView == nil) {
            return;
        }
        NSView *cv = win.contentView;

        if (g_webview == nil) {
            WKWebViewConfiguration *cfg = [[WKWebViewConfiguration alloc] init];
            @try {
                [cfg.preferences setValue:@YES forKey:@"developerExtrasEnabled"];
            } @catch (NSException *ignored) {
                (void)ignored;
            }
            g_webview = [[PimWebView alloc] initWithFrame:NSMakeRect(0, 0, w, h) configuration:cfg];
            g_webview.wantsLayer = YES;
            g_webview.autoresizingMask = NSViewNotSizable;
            [cv addSubview:g_webview positioned:NSWindowAbove relativeTo:nil];
        } else if (g_webview.superview != cv) {
            [g_webview removeFromSuperview];
            [cv addSubview:g_webview positioned:NSWindowAbove relativeTo:nil];
        }

        CGFloat cvH = cv.bounds.size.height;
        CGFloat nsY = cv.isFlipped ? y : (cvH - y - h);
        NSRect targetFrame = NSMakeRect(x, nsY, w, h);

        NSRect exclLocal = NSZeroRect;
        if (has_excl && ew > 0.0 && eh > 0.0) {
            CGFloat lx = ex - x;
            CGFloat topLocalY = ey - y;
            CGFloat ly = g_webview.isFlipped ? topLocalY : (h - topLocalY - eh);
            exclLocal = NSMakeRect(lx, ly, ew, eh);
        }

        g_webview.cardCornerRadius = corner_r;
        g_webview.excludedRect = exclLocal;
        g_webview.excludedRadius = er;

        if (!NSEqualRects(g_webview.frame, targetFrame)) {
            [g_webview setFrame:targetFrame];
        } else {
            [g_webview pimUpdateMask];
        }
        g_webview.hidden = NO;

        BOOL seqChanged = (reload_seq != g_loaded_seq);
        if (urlStr != nil) {
            if (seqChanged || g_loaded_url == nil || ![g_loaded_url isEqualToString:urlStr]) {
                g_loaded_url = [urlStr copy];
                g_loaded_html = nil;
                g_loaded_seq = reload_seq;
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
                [g_webview loadHTMLString:htmlStr baseURL:nil];
            }
        }
    });
}
