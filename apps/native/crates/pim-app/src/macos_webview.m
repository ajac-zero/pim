#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>
#include <stdio.h>

// The WKWebView of a Canvas web app. It lives inside a container view that Rune places, masks and commits with each frame
// (`El::native_view`), so nothing here moves or clips it. Every call comes from the view function, on the main thread.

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

static WKWebView *g_webview = nil;
static PimWebViewDelegate *g_nav_delegate = nil;

void pim_macos_webview_load(void *host_view, const char *url_cstr, const char *html_cstr) {
    NSView *host = (__bridge NSView *)host_view;
    if (host == nil) return;

    if (g_webview == nil) {
        WKWebViewConfiguration *cfg = [[WKWebViewConfiguration alloc] init];
        @try {
            [cfg.preferences setValue:@YES forKey:@"developerExtrasEnabled"];
        } @catch (NSException *ignored) {
            (void)ignored;
        }
        g_webview = [[WKWebView alloc] initWithFrame:host.bounds configuration:cfg];
        @try {
            [g_webview setValue:@NO forKey:@"drawsBackground"];
        } @catch (NSException *ignored) {
            (void)ignored;
        }
        g_nav_delegate = [[PimWebViewDelegate alloc] init];
        g_webview.navigationDelegate = g_nav_delegate;
        pim_wv_log(@"created WKWebView");
    }
    if (g_webview.superview != host) {
        [host addSubview:g_webview];
    }

    if (url_cstr != NULL) {
        NSString *urlStr = [NSString stringWithUTF8String:url_cstr];
        NSURL *url = urlStr != nil ? [NSURL URLWithString:urlStr] : nil;
        pim_wv_log([NSString stringWithFormat:@"loadURL: %@", urlStr]);
        if (url != nil) {
            [g_webview loadRequest:[NSURLRequest requestWithURL:url]];
        }
    } else if (html_cstr != NULL) {
        NSString *html = [NSString stringWithUTF8String:html_cstr];
        if (html != nil) {
            pim_wv_log([NSString stringWithFormat:@"loadHTML len=%lu", (unsigned long)html.length]);
            [g_webview loadHTMLString:html baseURL:nil];
        }
    }
}

void pim_macos_webview_clear(void) {
    [g_webview loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:@"about:blank"]]];
}
