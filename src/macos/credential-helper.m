#import <Cocoa/Cocoa.h>
#import <Security/Security.h>

static NSString *const kService = @"local.storyos.r45.model";
static NSString *const kAccount = @"api-key";

static NSMutableDictionary *itemQuery(void) {
    return [@{(__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
              (__bridge id)kSecAttrService: kService,
              (__bridge id)kSecAttrAccount: kAccount} mutableCopy];
}
static BOOL hasKey(void) {
    NSMutableDictionary *q = itemQuery(); q[(__bridge id)kSecMatchLimit] = (__bridge id)kSecMatchLimitOne; q[(__bridge id)kSecReturnAttributes] = @YES;
    CFTypeRef ignored = NULL; OSStatus st = SecItemCopyMatching((__bridge CFDictionaryRef)q, &ignored); if (ignored) CFRelease(ignored); return st == errSecSuccess;
}
static NSString *readKey(void) {
    NSMutableDictionary *q = itemQuery(); q[(__bridge id)kSecMatchLimit] = (__bridge id)kSecMatchLimitOne; q[(__bridge id)kSecReturnData] = @YES;
    CFTypeRef out = NULL; OSStatus st = SecItemCopyMatching((__bridge CFDictionaryRef)q, &out); if (st != errSecSuccess || !out) return nil;
    NSData *data = (__bridge_transfer NSData *)out; NSString *s = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding]; return [s stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
}
static OSStatus storeKey(NSString *key) {
    NSData *data = [key dataUsingEncoding:NSUTF8StringEncoding]; NSMutableDictionary *q = itemQuery();
    NSDictionary *changes = @{(__bridge id)kSecValueData: data, (__bridge id)kSecAttrLabel: @"StoryOS R45 独立模型 API Key"};
    OSStatus st = SecItemUpdate((__bridge CFDictionaryRef)q, (__bridge CFDictionaryRef)changes);
    if (st == errSecItemNotFound) {
        q[(__bridge id)kSecValueData] = data; q[(__bridge id)kSecAttrLabel] = @"StoryOS R45 独立模型 API Key"; q[(__bridge id)kSecAttrAccessible] = (__bridge id)kSecAttrAccessibleWhenUnlocked;
        st = SecItemAdd((__bridge CFDictionaryRef)q, NULL);
    }
    return st;
}
static OSStatus deleteKey(void) { OSStatus st = SecItemDelete((__bridge CFDictionaryRef)itemQuery()); return st == errSecItemNotFound ? errSecSuccess : st; }

// 辅助进程没有主应用的编辑菜单，显式转发系统文本编辑快捷键。
@interface StoryKeyField : NSSecureTextField
@end
@implementation StoryKeyField
- (BOOL)performKeyEquivalent:(NSEvent *)event {
    NSEventModifierFlags mods = event.modifierFlags & NSEventModifierFlagDeviceIndependentFlagsMask;
    if (mods == NSEventModifierFlagCommand && self.currentEditor) {
        NSString *key = event.charactersIgnoringModifiers.lowercaseString;
        if ([key isEqualToString:@"v"]) { [self.currentEditor paste:nil]; return YES; }
        if ([key isEqualToString:@"a"]) { [self.currentEditor selectAll:nil]; return YES; }
    }
    return [super performKeyEquivalent:event];
}
@end

@interface KeyPromptController : NSObject <NSWindowDelegate>
@property (strong) NSWindow *window; @property (strong) NSSecureTextField *secureField; @property (strong) NSTextField *feedback; @property (strong) NSString *target; @property (assign) BOOL completed; @property (assign) BOOL saved; @property (assign) long errorCode;
@end
@implementation KeyPromptController
- (void)saveClicked:(id)sender {
    (void)sender; NSString *key = [self.secureField.stringValue stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    if (key.length == 0) { self.feedback.stringValue = @"请填写 API Key；留空不会覆盖原凭据。"; return; }
    if (key.length > 8192) { self.feedback.stringValue = @"输入过长，请核对是否粘贴了额外内容。"; return; }
    OSStatus st = storeKey(key); self.secureField.stringValue = @"";
    if (st != errSecSuccess) { self.errorCode = (long)st; self.feedback.stringValue = [NSString stringWithFormat:@"无法写入 macOS 钥匙串（%ld）；没有保存，也没有发起网络请求。", (long)st]; return; }
    self.completed = YES; self.saved = YES; [NSApp stopModalWithCode:1]; [self.window orderOut:nil];
}
- (void)cancelClicked:(id)sender { (void)sender; self.completed = YES; self.saved = NO; self.secureField.stringValue = @""; [NSApp stopModalWithCode:0]; [self.window orderOut:nil]; }
- (void)windowWillClose:(NSNotification *)note { (void)note; if (!self.completed) { self.completed = YES; self.saved = NO; [NSApp stopModalWithCode:0]; } }
- (BOOL)run {
    self.window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 560, 248) styleMask:(NSWindowStyleMaskTitled | NSWindowStyleMaskClosable) backing:NSBackingStoreBuffered defer:NO];
    self.window.title = @"StoryOS R45 · 输入模型 API Key"; self.window.delegate = self; self.window.releasedWhenClosed = NO;
    NSView *content = self.window.contentView;
    NSTextField *title = [NSTextField wrappingLabelWithString:@"在 macOS 原生安全输入框中填写 API Key"]; title.font = [NSFont boldSystemFontOfSize:15]; title.frame = NSMakeRect(22, 202, 516, 26); [content addSubview:title];
    NSString *targetLine = self.target.length ? [NSString stringWithFormat:@"将保存到登录钥匙串，供 StoryOS 连接：%@", self.target.length > 100 ? [self.target substringToIndex:100] : self.target] : @"将保存到登录钥匙串，仅由 StoryOS 独立服务用于访问你配置的模型服务。";
    NSTextField *sub = [NSTextField wrappingLabelWithString:targetLine]; sub.textColor = [NSColor secondaryLabelColor]; sub.frame = NSMakeRect(22, 150, 516, 44); [content addSubview:sub];
    self.secureField = [[StoryKeyField alloc] initWithFrame:NSMakeRect(22, 112, 516, 28)]; self.secureField.placeholderString = @"在这里输入或按 ⌘V 粘贴 API Key"; self.secureField.accessibilityLabel = @"模型 API Key（安全输入）"; [content addSubview:self.secureField];
    self.feedback = [NSTextField wrappingLabelWithString:@"输入不会显示在 StoryOS 网页、日志、作品、导出或备份中。取消不会更改现有配置。"]; self.feedback.textColor = [NSColor secondaryLabelColor]; self.feedback.frame = NSMakeRect(22, 60, 516, 42); [content addSubview:self.feedback];
    NSButton *cancel = [NSButton buttonWithTitle:@"取消" target:self action:@selector(cancelClicked:)]; cancel.frame = NSMakeRect(342, 18, 84, 30); cancel.keyEquivalent = @"\033"; [content addSubview:cancel];
    NSButton *save = [NSButton buttonWithTitle:@"存入钥匙串" target:self action:@selector(saveClicked:)]; save.frame = NSMakeRect(430, 18, 108, 30); save.keyEquivalent = @"\r"; [content addSubview:save];
    [self.window center]; [NSApp activateIgnoringOtherApps:YES]; [self.window makeKeyAndOrderFront:nil]; [self.window makeFirstResponder:self.secureField];
    [NSApp runModalForWindow:self.window]; self.secureField.stringValue = @""; return self.saved;
}
@end

static void printJSON(BOOL ok, NSString *code, NSInteger status) {
    printf("{\"ok\":%s,\"code\":\"%s\",\"status\":%ld}\n", ok ? "true" : "false", code.UTF8String ?: "", (long)status); fflush(stdout);
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        NSArray<NSString *> *args = [NSProcessInfo processInfo].arguments; NSString *mode = args.count > 1 ? args[1] : @"--status"; NSString *target = @"";
        for (NSUInteger i = 2; i + 1 < args.count; i++) if ([args[i] isEqualToString:@"--target"]) target = args[i + 1];
        if ([mode isEqualToString:@"--status"]) { printJSON(YES, hasKey() ? @"present" : @"absent", 0); return 0; }
        if ([mode isEqualToString:@"--delete"]) { OSStatus st = deleteKey(); printJSON(st == errSecSuccess, st == errSecSuccess ? @"deleted" : @"keychain-error", st); return st == errSecSuccess ? 0 : 2; }
        if ([mode isEqualToString:@"--read"]) { NSString *key = readKey(); if (!key.length) return 3; NSData *d = [key dataUsingEncoding:NSUTF8StringEncoding]; if (!d.length) return 3; fwrite(d.bytes, 1, d.length, stdout); fflush(stdout); return 0; }
        if ([mode isEqualToString:@"--prompt-save"]) { [NSApplication sharedApplication]; [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory]; KeyPromptController *controller = [[KeyPromptController alloc] init]; controller.target = target; BOOL saved = [controller run]; printJSON(saved, saved ? @"saved" : (controller.errorCode ? @"keychain-error" : @"cancelled"), controller.errorCode); return saved ? 0 : (controller.errorCode ? 2 : 4); }
        fprintf(stderr, "unknown mode\n"); return 64;
    }
}
