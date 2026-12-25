// The menu bar icon and its popover. Rust (menubar.rs) sends the whole picture as JSON; this draws it and sends
// back what was pressed. Everything runs on the main queue.
#import <AppKit/AppKit.h>
#include <string.h>

typedef void (*PimMenuBarCallback)(const char *action, const char *argument);

static const CGFloat kWidth = 320.0;
static const CGFloat kInset = 14.0;
static const CGFloat kRow = 292.0; // kWidth - 2 * kInset
static const CGFloat kMaxMiddle = 440.0;

// Pim's pixel mark (assets/pim-icon.svg): 8 columns by 4 rows, spelling "pim".
static const char *const kMark[4] = {"###.....", "#.#.####", "##.#.#.#", "#..#.#.#"};

// A template image, so macOS tints it for light and dark menu bars. 2pt cells stay whole pixels at 1x and 2x.
static NSImage *PimMenuBarIcon(void) {
    NSImage *image = [NSImage imageWithSize:NSMakeSize(18, 18)
                                    flipped:YES
                             drawingHandler:^BOOL(NSRect rect) {
                                 (void)rect;
                                 [[NSColor blackColor] setFill];
                                 for (int y = 0; y < 4; y++) {
                                     for (int x = 0; x < 8; x++) {
                                         if (kMark[y][x] == '#') {
                                             NSRectFill(NSMakeRect(1 + x * 2, 5 + y * 2, 2, 2));
                                         }
                                     }
                                 }
                                 return YES;
                             }];
    [image setTemplate:YES];
    image.accessibilityDescription = @"Pim";
    return image;
}

// ---- JSON reading: anything of the wrong kind reads as empty ----

static NSString *PimText(NSDictionary *d, NSString *key) {
    id v = d[key];
    return [v isKindOfClass:[NSString class]] ? v : @"";
}

static NSArray *PimList(NSDictionary *d, NSString *key) {
    id v = d[key];
    return [v isKindOfClass:[NSArray class]] ? v : @[];
}

static NSNumber *PimNumber(NSDictionary *d, NSString *key) {
    id v = d[key];
    return [v isKindOfClass:[NSNumber class]] ? v : nil;
}

static NSColor *PimLevelColor(NSString *level) {
    if ([level isEqualToString:@"bad"]) return [NSColor systemRedColor];
    if ([level isEqualToString:@"warn"]) return [NSColor systemOrangeColor];
    return [NSColor systemGreenColor];
}

static NSString *PimResets(NSNumber *atMs) {
    if (atMs == nil) return nil;
    long long seconds = (long long)(atMs.doubleValue / 1000.0 - [[NSDate date] timeIntervalSince1970]);
    if (seconds <= 0) return @"reset due";
    if (seconds < 3600) return [NSString stringWithFormat:@"resets in %lldm", MAX(1LL, seconds / 60)];
    if (seconds < 86400) return [NSString stringWithFormat:@"resets in %lldh %lldm", seconds / 3600, (seconds % 3600) / 60];
    return [NSString stringWithFormat:@"resets in %lldd %lldh", seconds / 86400, (seconds % 86400) / 3600];
}

// ---- small views ----

@interface PimBar : NSView
@property(nonatomic) CGFloat fraction;
@property(nonatomic, strong) NSColor *color;
@end

@implementation PimBar
- (NSSize)intrinsicContentSize {
    return NSMakeSize(NSViewNoIntrinsicMetric, 6);
}
- (void)drawRect:(NSRect)dirty {
    (void)dirty;
    NSRect track = self.bounds;
    [[NSColor quaternaryLabelColor] setFill];
    [[NSBezierPath bezierPathWithRoundedRect:track xRadius:3 yRadius:3] fill];
    CGFloat width = NSWidth(track) * MAX(0, MIN(1, self.fraction));
    if (width > 0) {
        NSRect filled = track;
        filled.size.width = MAX(width, 6);
        [self.color setFill];
        [[NSBezierPath bezierPathWithRoundedRect:filled xRadius:3 yRadius:3] fill];
    }
}
@end

@interface PimFlippedClip : NSClipView
@end
@implementation PimFlippedClip
- (BOOL)isFlipped {
    return YES;
}
@end

static NSTextField *PimLabel(NSString *text, CGFloat size, NSFontWeight weight, NSColor *color) {
    NSTextField *label = [NSTextField labelWithString:text ?: @""];
    label.font = [NSFont systemFontOfSize:size weight:weight];
    label.textColor = color;
    label.lineBreakMode = NSLineBreakByTruncatingTail;
    [label setContentCompressionResistancePriority:NSLayoutPriorityDefaultLow
                                    forOrientation:NSLayoutConstraintOrientationHorizontal];
    return label;
}

static NSStackView *PimColumn(CGFloat spacing) {
    NSStackView *stack = [[NSStackView alloc] init];
    stack.orientation = NSUserInterfaceLayoutOrientationVertical;
    stack.alignment = NSLayoutAttributeLeading;
    stack.spacing = spacing;
    stack.translatesAutoresizingMaskIntoConstraints = NO;
    return stack;
}

// Views in a line, the first group at the left and the second at the right.
static NSStackView *PimLine(NSArray<NSView *> *left, NSArray<NSView *> *right) {
    NSStackView *line = [[NSStackView alloc] init];
    line.orientation = NSUserInterfaceLayoutOrientationHorizontal;
    line.spacing = 6;
    for (NSView *v in left) [line addView:v inGravity:NSStackViewGravityLeading];
    for (NSView *v in right) [line addView:v inGravity:NSStackViewGravityTrailing];
    [line.widthAnchor constraintEqualToConstant:kRow].active = YES;
    return line;
}

static NSBox *PimSeparator(void) {
    NSBox *box = [[NSBox alloc] init];
    box.boxType = NSBoxSeparator;
    [box.widthAnchor constraintEqualToConstant:kRow].active = YES;
    return box;
}

// ---- the controller ----

@interface PimMenuBar : NSObject <NSPopoverDelegate>
@property(nonatomic, strong) NSStatusItem *item;
@property(nonatomic, strong) NSPopover *popover;
@property(nonatomic, strong) NSDictionary *state;
@property(nonatomic, strong) id outsideClicks;
@property(nonatomic) PimMenuBarCallback callback;
@end

@implementation PimMenuBar

- (void)send:(NSString *)action argument:(NSString *)argument {
    if (self.callback) self.callback(action.UTF8String, argument.UTF8String ?: "");
}

- (NSButton *)button:(NSString *)title action:(SEL)action {
    NSButton *button = [NSButton buttonWithTitle:title target:self action:action];
    button.bezelStyle = NSBezelStyleRounded;
    button.controlSize = NSControlSizeSmall;
    button.font = [NSFont systemFontOfSize:[NSFont smallSystemFontSize]];
    return button;
}

- (NSView *)header {
    NSString *tone = PimText(self.state, @"outpostTone");
    NSColor *color = [tone isEqualToString:@"good"]   ? [NSColor systemGreenColor]
                     : [tone isEqualToString:@"warn"] ? [NSColor systemOrangeColor]
                     : [tone isEqualToString:@"bad"]  ? [NSColor systemRedColor]
                                                      : [NSColor tertiaryLabelColor];
    BOOL refreshing = [PimNumber(self.state, @"refreshing") boolValue];
    NSButton *refresh = [self button:refreshing ? @"Refreshing…" : @"Refresh" action:@selector(refresh:)];
    refresh.enabled = !refreshing && [PimNumber(self.state, @"signedIn") boolValue];
    NSString *outpost = [NSString stringWithFormat:@"Outpost: %@", PimText(self.state, @"outpostLabel")];
    return PimLine(@[
        PimLabel(@"Pim", 14, NSFontWeightBold, [NSColor labelColor]),
        PimLabel(@"●", 9, NSFontWeightRegular, color),
        PimLabel(outpost, 11, NSFontWeightRegular, [NSColor secondaryLabelColor]),
    ],
                   @[ refresh ]);
}

- (NSView *)harness:(NSDictionary *)h {
    NSStackView *column = PimColumn(5);
    NSString *plan = PimText(h, @"plan");
    [column addArrangedSubview:PimLine(@[ PimLabel(PimText(h, @"name"), 12, NSFontWeightSemibold, [NSColor labelColor]) ],
                                       plan.length ? @[ PimLabel(plan, 11, NSFontWeightRegular, [NSColor secondaryLabelColor]) ] : @[])];
    NSString *status = PimText(h, @"status");
    if (status.length) {
        [column addArrangedSubview:PimLabel(status, 11, NSFontWeightRegular, [NSColor secondaryLabelColor])];
    }
    for (NSDictionary *bucket in PimList(h, @"buckets")) {
        if (![bucket isKindOfClass:[NSDictionary class]]) continue;
        double left = [PimNumber(bucket, @"percentLeft") doubleValue];
        NSString *resets = PimResets(PimNumber(bucket, @"resetsAtMs"));
        NSString *detail = [NSString stringWithFormat:@"%.0f%% left", left];
        if (resets) detail = [detail stringByAppendingFormat:@" · %@", resets];
        [column addArrangedSubview:PimLine(@[ PimLabel(PimText(bucket, @"label"), 11, NSFontWeightMedium, [NSColor labelColor]) ],
                                           @[ PimLabel(detail, 11, NSFontWeightRegular, [NSColor secondaryLabelColor]) ])];
        PimBar *bar = [[PimBar alloc] init];
        bar.fraction = left / 100.0;
        bar.color = PimLevelColor(PimText(bucket, @"level"));
        bar.translatesAutoresizingMaskIntoConstraints = NO;
        [bar.widthAnchor constraintEqualToConstant:kRow].active = YES;
        [bar setAccessibilityElement:YES];
        [bar setAccessibilityLabel:[NSString stringWithFormat:@"%@: %@", PimText(bucket, @"label"), detail]];
        [column addArrangedSubview:bar];
    }
    NSString *credits = PimText(h, @"credits");
    if (credits.length) {
        [column addArrangedSubview:PimLabel(credits, 11, NSFontWeightRegular, [NSColor secondaryLabelColor])];
    }
    return column;
}

- (NSView *)thread:(NSDictionary *)thread {
    NSMutableParagraphStyle *style = [[NSMutableParagraphStyle alloc] init];
    style.lineBreakMode = NSLineBreakByTruncatingTail;
    NSMutableAttributedString *title = [[NSMutableAttributedString alloc]
        initWithString:PimText(thread, @"title")
            attributes:@{NSFontAttributeName : [NSFont systemFontOfSize:12],
                         NSForegroundColorAttributeName : [NSColor labelColor],
                         NSParagraphStyleAttributeName : style}];
    [title appendAttributedString:[[NSAttributedString alloc]
                                      initWithString:[@"\n" stringByAppendingString:PimText(thread, @"detail")]
                                          attributes:@{NSFontAttributeName : [NSFont systemFontOfSize:10],
                                                       NSForegroundColorAttributeName : [NSColor secondaryLabelColor],
                                                       NSParagraphStyleAttributeName : style}]];
    NSButton *row = [NSButton buttonWithTitle:@"" target:self action:@selector(openThread:)];
    row.bordered = NO;
    row.attributedTitle = title;
    row.alignment = NSTextAlignmentLeft;
    row.identifier = PimText(thread, @"id");
    ((NSButtonCell *)row.cell).wraps = YES;
    row.translatesAutoresizingMaskIntoConstraints = NO;
    [row.widthAnchor constraintEqualToConstant:kRow].active = YES;
    [row.heightAnchor constraintEqualToConstant:32].active = YES;
    return row;
}

// The popover's whole content, built fresh from the last state.
- (NSView *)content {
    NSStackView *middle = PimColumn(12);
    NSString *error = PimText(self.state, @"error");
    if (error.length) {
        NSTextField *label = PimLabel(error, 11, NSFontWeightRegular, [NSColor systemRedColor]);
        label.lineBreakMode = NSLineBreakByWordWrapping;
        label.maximumNumberOfLines = 4;
        label.preferredMaxLayoutWidth = kRow;
        [middle addArrangedSubview:label];
    }
    NSString *empty = PimText(self.state, @"empty");
    if (empty.length) {
        [middle addArrangedSubview:PimLabel(empty, 12, NSFontWeightRegular, [NSColor secondaryLabelColor])];
    }
    for (NSDictionary *h in PimList(self.state, @"harnesses")) {
        if ([h isKindOfClass:[NSDictionary class]]) [middle addArrangedSubview:[self harness:h]];
    }
    NSArray *threads = PimList(self.state, @"threads");
    if (threads.count) {
        NSStackView *column = PimColumn(4);
        [column addArrangedSubview:PimLabel(@"Active threads", 11, NSFontWeightSemibold, [NSColor secondaryLabelColor])];
        for (NSDictionary *thread in threads) {
            if ([thread isKindOfClass:[NSDictionary class]]) [column addArrangedSubview:[self thread:thread]];
        }
        [middle addArrangedSubview:column];
    }

    NSScrollView *scroll = [[NSScrollView alloc] init];
    scroll.drawsBackground = NO;
    scroll.hasVerticalScroller = YES;
    scroll.autohidesScrollers = YES;
    scroll.scrollerStyle = NSScrollerStyleOverlay;
    scroll.translatesAutoresizingMaskIntoConstraints = NO;
    PimFlippedClip *clip = [[PimFlippedClip alloc] init];
    clip.drawsBackground = NO;
    scroll.contentView = clip;
    scroll.documentView = middle;
    [middle.widthAnchor constraintEqualToConstant:kRow].active = YES;
    [middle.topAnchor constraintEqualToAnchor:clip.topAnchor].active = YES;
    [middle.leadingAnchor constraintEqualToAnchor:clip.leadingAnchor].active = YES;
    [scroll.widthAnchor constraintEqualToConstant:kRow].active = YES;
    [middle layoutSubtreeIfNeeded];
    [scroll.heightAnchor constraintEqualToConstant:MIN(middle.fittingSize.height, kMaxMiddle)].active = YES;

    NSStackView *all = PimColumn(10);
    all.edgeInsets = NSEdgeInsetsMake(12, kInset, 12, kInset);
    [all addArrangedSubview:[self header]];
    [all addArrangedSubview:PimSeparator()];
    if (middle.arrangedSubviews.count) {
        [all addArrangedSubview:scroll];
        [all addArrangedSubview:PimSeparator()];
    }
    [all addArrangedSubview:PimLine(@[ [self button:@"Open Pim" action:@selector(openPim:)],
                                       [self button:@"Coding" action:@selector(openCoding:)] ],
                                    @[ [self button:@"Quit Pim" action:@selector(quit:)] ])];

    NSVisualEffectView *frosted = [[NSVisualEffectView alloc] init];
    frosted.material = NSVisualEffectMaterialPopover;
    frosted.blendingMode = NSVisualEffectBlendingModeBehindWindow;
    frosted.state = NSVisualEffectStateActive;
    [frosted addSubview:all];
    [NSLayoutConstraint activateConstraints:@[
        [all.topAnchor constraintEqualToAnchor:frosted.topAnchor],
        [all.bottomAnchor constraintEqualToAnchor:frosted.bottomAnchor],
        [all.leadingAnchor constraintEqualToAnchor:frosted.leadingAnchor],
        [all.widthAnchor constraintEqualToConstant:kWidth],
    ]];
    [all layoutSubtreeIfNeeded];
    frosted.frame = NSMakeRect(0, 0, kWidth, all.fittingSize.height);
    return frosted;
}

- (void)rebuild {
    NSViewController *controller = [[NSViewController alloc] init];
    controller.view = [self content];
    NSSize size = controller.view.frame.size;
    self.popover.contentViewController = controller;
    self.popover.contentSize = size;
}

- (void)toggle:(id)sender {
    (void)sender;
    if (self.popover.shown) {
        [self.popover performClose:nil];
        return;
    }
    [self rebuild];
    NSStatusBarButton *button = self.item.button;
    [self.popover showRelativeToRect:button.bounds ofView:button preferredEdge:NSRectEdgeMinY];
    NSWindow *window = self.popover.contentViewController.view.window;
    // Pim is often hidden (--background), and its popover must still show.
    window.canHide = NO;
    [window orderFrontRegardless];
    [window makeKeyWindow];
    // A transient popover of an app that isn't active doesn't hear clicks elsewhere.
    __weak PimMenuBar *weak = self;
    self.outsideClicks = [NSEvent addGlobalMonitorForEventsMatchingMask:NSEventMaskLeftMouseDown | NSEventMaskRightMouseDown
                                                               handler:^(NSEvent *event) {
                                                                   (void)event;
                                                                   [weak.popover performClose:nil];
                                                               }];
    [self send:@"opened" argument:@""];
}

- (void)popoverDidClose:(NSNotification *)notification {
    (void)notification;
    if (self.outsideClicks) {
        [NSEvent removeMonitor:self.outsideClicks];
        self.outsideClicks = nil;
    }
}

// Closes the popover and brings Pim forward, then lets Rust show what was asked for.
- (void)show:(NSString *)action argument:(NSString *)argument {
    [self.popover performClose:nil];
    [NSApp unhide:nil];
    [NSApp activateIgnoringOtherApps:YES];
    [self send:action argument:argument];
}

- (void)refresh:(id)sender {
    (void)sender;
    [self send:@"refresh" argument:@""];
}
- (void)openPim:(id)sender {
    (void)sender;
    [self show:@"open" argument:@""];
}
- (void)openCoding:(id)sender {
    (void)sender;
    [self show:@"coding" argument:@""];
}
- (void)openThread:(NSButton *)sender {
    [self show:@"thread" argument:sender.identifier ?: @""];
}
- (void)quit:(id)sender {
    (void)sender;
    [self.popover performClose:nil];
    [self send:@"quit" argument:@""];
}

@end

static PimMenuBar *g_menubar = nil;

static PimMenuBar *PimShared(void) {
    if (g_menubar == nil) {
        g_menubar = [[PimMenuBar alloc] init];
        g_menubar.state = @{};
    }
    return g_menubar;
}

void pim_macos_menubar_init(PimMenuBarCallback callback) {
    dispatch_async(dispatch_get_main_queue(), ^{
        PimMenuBar *bar = PimShared();
        bar.callback = callback;
        if (bar.item != nil) return;
        bar.popover = [[NSPopover alloc] init];
        bar.popover.behavior = NSPopoverBehaviorTransient;
        bar.popover.delegate = bar;
        bar.item = [[NSStatusBar systemStatusBar] statusItemWithLength:NSSquareStatusItemLength];
        bar.item.button.image = PimMenuBarIcon();
        bar.item.button.toolTip = @"Pim";
        bar.item.button.target = bar;
        bar.item.button.action = @selector(toggle:);
    });
}

void pim_macos_menubar_update(const char *json) {
    if (json == NULL) return;
    // Copied now: the caller frees its string when this returns.
    NSData *data = [NSData dataWithBytes:json length:strlen(json)];
    dispatch_async(dispatch_get_main_queue(), ^{
        id state = [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL];
        if (![state isKindOfClass:[NSDictionary class]]) return;
        PimMenuBar *bar = PimShared();
        bar.state = state;
        if (bar.popover.shown) [bar rebuild];
    });
}
