#import <AppKit/AppKit.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
#import <UserNotifications/UserNotifications.h>
#include <stdlib.h>
#include <string.h>

typedef void (*PimNotifyClickCallback)(const char *chat_id);
static PimNotifyClickCallback g_click_cb = NULL;

@interface PimNotificationDelegate : NSObject <UNUserNotificationCenterDelegate>
@end

@implementation PimNotificationDelegate

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
       willPresentNotification:(UNNotification *)notification
         withCompletionHandler:(void (^)(UNNotificationPresentationOptions options))completionHandler {
    (void)center;
    (void)notification;
    completionHandler(UNNotificationPresentationOptionBanner |
                      UNNotificationPresentationOptionSound |
                      UNNotificationPresentationOptionList);
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
didReceiveNotificationResponse:(UNNotificationResponse *)response
         withCompletionHandler:(void (^)(void))completionHandler {
    (void)center;
    NSDictionary *info = response.notification.request.content.userInfo;
    NSString *chatId = [info[@"chat_id"] isKindOfClass:[NSString class]] ? info[@"chat_id"] : @"";
    char *copy = strdup([chatId UTF8String] ?: "");

    dispatch_async(dispatch_get_main_queue(), ^{
        [NSApp unhide:nil];
        [NSApp activateIgnoringOtherApps:YES];
        for (NSWindow *win in [NSApp windows]) {
            if ([win isMiniaturized]) {
                [win deminiaturize:nil];
            }
            [win makeKeyAndOrderFront:nil];
        }
        if (g_click_cb != NULL) {
            g_click_cb(copy ? copy : "");
        }
        free(copy);
        completionHandler();
    });
}

@end

static PimNotificationDelegate *g_delegate = nil;

static BOOL pim_has_app_bundle(void) {
    NSString *bid = [[NSBundle mainBundle] bundleIdentifier];
    return bid != nil && [bid length] > 0;
}

void pim_macos_notify_init(PimNotifyClickCallback on_click) {
    g_click_cb = on_click;
    if (!pim_has_app_bundle()) {
        return;
    }
    dispatch_async(dispatch_get_main_queue(), ^{
        if (g_delegate == nil) {
            g_delegate = [[PimNotificationDelegate alloc] init];
        }
        UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
        center.delegate = g_delegate;
        UNAuthorizationOptions opts =
            UNAuthorizationOptionAlert | UNAuthorizationOptionSound | UNAuthorizationOptionBadge;
        [center requestAuthorizationWithOptions:opts completionHandler:^(BOOL granted, NSError *error) {
            (void)granted;
            (void)error;
        }];
    });
}

void pim_macos_notify_send(const char *title, const char *body, const char *chat_id) {
    if (!pim_has_app_bundle()) {
        return;
    }
    NSString *nsTitle = title ? [NSString stringWithUTF8String:title] : @"Pim";
    NSString *nsBody = body ? [NSString stringWithUTF8String:body] : @"";
    NSString *nsChat = chat_id ? [NSString stringWithUTF8String:chat_id] : @"";

    dispatch_async(dispatch_get_main_queue(), ^{
        UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
        UNMutableNotificationContent *content = [[UNMutableNotificationContent alloc] init];
        content.title = nsTitle ?: @"Pim";
        content.body = nsBody ?: @"";
        content.sound = [UNNotificationSound defaultSound];
        if (nsChat.length > 0) {
            content.userInfo = @{ @"chat_id": nsChat };
        }
        NSString *ident = [[NSUUID UUID] UUIDString];
        UNNotificationRequest *req =
            [UNNotificationRequest requestWithIdentifier:ident content:content trigger:nil];
        [center addNotificationRequest:req withCompletionHandler:^(NSError *error) {
            (void)error;
        }];
    });
}

void pim_macos_hide_app(void) {
    dispatch_async(dispatch_get_main_queue(), ^{
        [NSApp hide:nil];
    });
}

static NSData *pim_png_from_image(NSImage *image) {
    NSData *tiff = [image TIFFRepresentation];
    NSBitmapImageRep *rep = tiff ? [NSBitmapImageRep imageRepWithData:tiff] : nil;
    return rep ? [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}] : nil;
}

// The picture a pasteboard holds, as PNG, or nil when pasting it should stay the text field's business.
static NSData *pim_pasteboard_png(NSPasteboard *pb) {
    // Files copied in Finder come first: beside their URLs the pasteboard carries each file's icon as TIFF, which is
    // not the picture.
    NSArray<NSURL *> *files = [pb readObjectsForClasses:@[ [NSURL class] ]
                                                options:@{ NSPasteboardURLReadingFileURLsOnlyKey : @YES }];
    if (files.count > 0) {
        for (NSURL *url in files) {
            UTType *type = nil;
            [url getResourceValue:&type forKey:NSURLContentTypeKey error:nil];
            if (![type conformsToType:UTTypeImage]) {
                continue;
            }
            NSData *png = pim_png_from_image([[NSImage alloc] initWithContentsOfURL:url]);
            if (png) {
                return png;
            }
        }
        return nil;
    }
    NSData *png = [pb dataForType:NSPasteboardTypePNG];
    if (png) {
        return png;
    }
    NSData *tiff = [pb dataForType:NSPasteboardTypeTIFF];
    if (tiff) {
        NSBitmapImageRep *rep = [NSBitmapImageRep imageRepWithData:tiff];
        if (rep) {
            return [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
        }
    }
    // Any other picture format AppKit reads. Not when there is text too: rich text often travels with a PDF of itself.
    if ([pb availableTypeFromArray:@[ NSPasteboardTypeString ]]) {
        return nil;
    }
    return pim_png_from_image([[NSImage alloc] initWithPasteboard:pb]);
}

int pim_macos_clipboard_image_png(uint8_t **out_ptr, size_t *out_len) {
    if (!out_ptr || !out_len) {
        return 0;
    }
    *out_ptr = NULL;
    *out_len = 0;
    @autoreleasepool {
        NSData *png = pim_pasteboard_png([NSPasteboard generalPasteboard]);
        if (!png || png.length == 0) {
            return 0;
        }
        uint8_t *buf = (uint8_t *)malloc(png.length);
        if (!buf) {
            return 0;
        }
        memcpy(buf, png.bytes, png.length);
        *out_ptr = buf;
        *out_len = (size_t)png.length;
        return 1;
    }
}

void pim_macos_clipboard_free(uint8_t *ptr) {
    if (ptr) {
        free(ptr);
    }
}

// Asks for files with the Finder's own panel. Returns how many bytes of NUL-terminated UTF-8 paths `*out_ptr` holds,
// which is 0 when the panel was cancelled; the buffer is freed with pim_macos_pick_files_free. AppKit runs on the main
// thread, so a caller on another thread waits for it: call this off the main thread, so that the panel is not run from
// inside one of the window's own event handlers.
static size_t pim_run_open_panel(uint8_t **out_ptr) {
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.canChooseFiles = YES;
    panel.canChooseDirectories = NO;
    panel.allowsMultipleSelection = YES;
    panel.resolvesAliases = YES;
    panel.prompt = @"Attach";
    if ([panel runModal] != NSModalResponseOK) {
        return 0;
    }
    NSMutableData *paths = [NSMutableData data];
    for (NSURL *url in panel.URLs) {
        const char *path = url.fileSystemRepresentation;
        if (url.isFileURL && path) {
            [paths appendBytes:path length:strlen(path) + 1];
        }
    }
    if (paths.length == 0) {
        return 0;
    }
    uint8_t *buf = (uint8_t *)malloc(paths.length);
    if (!buf) {
        return 0;
    }
    memcpy(buf, paths.bytes, paths.length);
    *out_ptr = buf;
    return (size_t)paths.length;
}

size_t pim_macos_pick_files(uint8_t **out_ptr) {
    if (!out_ptr) {
        return 0;
    }
    *out_ptr = NULL;
    __block size_t len = 0;
    dispatch_block_t ask = ^{
        @autoreleasepool {
            len = pim_run_open_panel(out_ptr);
        }
    };
    if ([NSThread isMainThread]) {
        ask();
    } else {
        dispatch_sync(dispatch_get_main_queue(), ask);
    }
    return len;
}

void pim_macos_pick_files_free(uint8_t *ptr) {
    if (ptr) {
        free(ptr);
    }
}
