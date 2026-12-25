#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>
#include <stdio.h>

// The WKWebView of a Canvas web app. It lives inside a container view that Rune places, masks and commits with each frame
// (`El::native_view`), so nothing here moves or clips it. Every call comes from the view function, on the main thread.
//
// Each load gets a new WKWebView. A page can wedge its WebContent process, and a view keeps sending its requests to that
// process, so reusing one would leave Reload and every later app stuck behind the hung page.

static void pim_wv_log(NSString *msg) {
    FILE *f = fopen("/tmp/pim-webview.log", "a");
    if (!f) return;
    fprintf(f, "[%.3f] %s\n", [[NSDate date] timeIntervalSince1970], [msg UTF8String] ?: "");
    fclose(f);
}

@interface PimWebViewDelegate : NSObject <WKNavigationDelegate>
@end

static WKWebView *g_webview = nil;
static PimWebViewDelegate *g_nav_delegate = nil;
// What was last loaded and where, to load it again if its process dies.
static __weak NSView *g_host = nil;
static NSString *g_url = nil;
static NSString *g_html = nil;

// At most this many automatic recoveries in the window, so a page that always crashes does not loop.
enum { PIM_MAX_RECOVERIES = 2 };
static const NSTimeInterval PIM_RECOVERY_WINDOW = 10.0;
// System uptime of the latest recoveries, newest first; 0 is an unused slot.
static NSTimeInterval g_recoveries[PIM_MAX_RECOVERIES];

static void pim_wv_destroy(void) {
    if (g_webview == nil) return;
    [g_webview stopLoading];
    g_webview.navigationDelegate = nil;
    [g_webview removeFromSuperview];
    g_webview = nil;
    g_nav_delegate = nil;
}

// Replaces any web view with a new one in g_host, showing g_url or else g_html.
static void pim_wv_recreate(void) {
    pim_wv_destroy();
    NSView *host = g_host;
    if (host == nil) return;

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
    g_webview.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    [host addSubview:g_webview];
    pim_wv_log(@"created WKWebView");

    if (g_url != nil) {
        NSURL *url = [NSURL URLWithString:g_url];
        pim_wv_log([NSString stringWithFormat:@"loadURL: %@", g_url]);
        if (url != nil) {
            [g_webview loadRequest:[NSURLRequest requestWithURL:url]];
        }
    } else if (g_html != nil) {
        pim_wv_log([NSString stringWithFormat:@"loadHTML len=%lu", (unsigned long)g_html.length]);
        [g_webview loadHTMLString:g_html baseURL:nil];
    }
}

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

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)webView {
    pim_wv_log([NSString stringWithFormat:@"WebContent process terminated: %@", webView.URL.absoluteString]);
    // Not from inside WebKit's callback, which is still using the view this would release.
    dispatch_async(dispatch_get_main_queue(), ^{
        // Closed or replaced in the meantime.
        if (webView != g_webview) return;
        NSTimeInterval now = [NSProcessInfo processInfo].systemUptime;
        NSTimeInterval oldest = g_recoveries[PIM_MAX_RECOVERIES - 1];
        if (oldest > 0 && now - oldest < PIM_RECOVERY_WINDOW) {
            pim_wv_log(@"not recovering: the page keeps terminating");
            return;
        }
        for (int i = PIM_MAX_RECOVERIES - 1; i > 0; i--) g_recoveries[i] = g_recoveries[i - 1];
        g_recoveries[0] = now;
        pim_wv_recreate();
    });
}

@end

void pim_macos_webview_load(void *host_view, const char *url_cstr, const char *html_cstr) {
    NSView *host = (__bridge NSView *)host_view;
    if (host == nil) return;

    g_host = host;
    g_url = url_cstr != NULL ? [NSString stringWithUTF8String:url_cstr] : nil;
    g_html = html_cstr != NULL ? [NSString stringWithUTF8String:html_cstr] : nil;
    // A load the person asked for starts with the full number of recoveries.
    for (int i = 0; i < PIM_MAX_RECOVERIES; i++) g_recoveries[i] = 0;
    pim_wv_recreate();
}

void pim_macos_webview_clear(void) {
    pim_wv_destroy();
    g_host = nil;
    g_url = nil;
    g_html = nil;
}
