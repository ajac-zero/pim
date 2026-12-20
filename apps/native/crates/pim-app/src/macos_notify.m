#import <AppKit/AppKit.h>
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
