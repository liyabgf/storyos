#import <Cocoa/Cocoa.h>
#import <signal.h>
#import <unistd.h>
#import <errno.h>
#import <sys/wait.h>
#import <string.h>

static NSTask *gPrimary = nil;
static volatile sig_atomic_t gPrimaryPid = 0;
static NSMutableSet<NSTask *> *gHelpers = nil;
static NSMutableData *gDiagnostics = nil;
static BOOL gCaptureDiagnostics = NO;
static BOOL gTerminating = NO;
static NSString *gNodePath = nil;
static NSString *gScriptPath = nil;
static NSArray<NSString *> *gServerArgs = nil;

static void forwardBytes(NSData *data, int fd) {
    const uint8_t *bytes = (const uint8_t *)data.bytes;
    size_t remaining = data.length;
    while (remaining > 0) {
        ssize_t written = write(fd, bytes, remaining);
        if (written <= 0) { if (errno == EINTR) continue; break; }
        bytes += written; remaining -= (size_t)written;
    }
}

static void attachOutput(NSTask *task) {
    NSPipe *outPipe = [NSPipe pipe]; NSPipe *errPipe = [NSPipe pipe];
    task.standardOutput = outPipe; task.standardError = errPipe;
    outPipe.fileHandleForReading.readabilityHandler = ^(NSFileHandle *h) {
        NSData *d = h.availableData; if (d.length == 0) { h.readabilityHandler = nil; return; }
        forwardBytes(d, STDOUT_FILENO);
    };
    errPipe.fileHandleForReading.readabilityHandler = ^(NSFileHandle *h) {
        NSData *d = h.availableData; if (d.length == 0) { h.readabilityHandler = nil; return; }
        forwardBytes(d, STDERR_FILENO);
        if (gCaptureDiagnostics && gDiagnostics) { [gDiagnostics appendData:d]; if (gDiagnostics.length > 128 * 1024) [gDiagnostics replaceBytesInRange:NSMakeRange(0, gDiagnostics.length - 64 * 1024) withBytes:NULL length:0]; }
    };
}

static NSTask *makeServerTask(void) {
    NSTask *task = [[NSTask alloc] init];
    task.executableURL = [NSURL fileURLWithPath:gNodePath];
    NSMutableArray<NSString *> *args = [NSMutableArray arrayWithObject:gScriptPath];
    [args addObjectsFromArray:gServerArgs];
    task.arguments = args;
    task.currentDirectoryURL = [NSURL fileURLWithPath:[gScriptPath stringByDeletingLastPathComponent]];
    attachOutput(task);
    return task;
}

static void startPrimary(void);
static void startReopenHelper(void);

@interface StoryOSLauncherDelegate : NSObject <NSApplicationDelegate>
@end

static NSString *diagnosticSummary(void) {
    if (!gDiagnostics || gDiagnostics.length == 0) return @"本地服务没有返回详细原因。请确认应用包完整、数据目录可写；已保存作品未被改动。";
    NSString *text = [[NSString alloc] initWithData:gDiagnostics encoding:NSUTF8StringEncoding];
    if (!text) text = @"本地服务输出无法解码。";
    if (text.length > 1600) text = [text substringFromIndex:text.length - 1600];
    return [text stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
}

static void presentStartupFailure(void) {
    NSAlert *alert = [[NSAlert alloc] init];
    alert.alertStyle = NSAlertStyleCritical;
    alert.messageText = @"StoryOS 未能启动";
    alert.informativeText = diagnosticSummary();
    [alert addButtonWithTitle:@"重试"];
    [alert addButtonWithTitle:@"退出"];
    NSModalResponse choice = [alert runModal];
    if (choice == NSAlertFirstButtonReturn) { gCaptureDiagnostics = YES; gDiagnostics = [NSMutableData data]; startPrimary(); }
    else { gTerminating = YES; [NSApp terminate:nil]; }
}

static void startPrimary(void) {
    if (gTerminating) return;
    if (![[NSFileManager defaultManager] isExecutableFileAtPath:gNodePath] || ![[NSFileManager defaultManager] fileExistsAtPath:gScriptPath]) { presentStartupFailure(); return; }
    NSTask *task = makeServerTask(); gPrimary = task;
    __weak NSTask *weakTask = task;
    task.terminationHandler = ^(NSTask *finished) {
        int status = finished.terminationStatus; BOOL signal = finished.terminationReason == NSTaskTerminationReasonUncaughtSignal;
        dispatch_async(dispatch_get_main_queue(), ^{
            if (gPrimary != weakTask) return; gPrimary = nil; if (gTerminating) return;
            if (status != 0 || signal) presentStartupFailure();
            else [NSApp terminate:nil];
        });
    };
    NSError *error = nil;
    if (![task launchAndReturnError:&error]) { gPrimary = nil; if (gDiagnostics.length == 0) [gDiagnostics appendData:[[error localizedDescription] dataUsingEncoding:NSUTF8StringEncoding]]; presentStartupFailure(); } else { gPrimaryPid = (sig_atomic_t)task.processIdentifier; }
}

static void startReopenHelper(void) {
    NSTask *helper = makeServerTask(); [gHelpers addObject:helper];
    helper.terminationHandler = ^(NSTask *finished) { dispatch_async(dispatch_get_main_queue(), ^{ [gHelpers removeObject:finished]; }); };
    NSError *error = nil;
    if (![helper launchAndReturnError:&error]) { [gHelpers removeObject:helper]; }
}

static void handleTerminationSignal(int number) {
    sig_atomic_t pid = gPrimaryPid; gTerminating = YES;
    if (pid > 0) {
        kill((pid_t)pid, number);
        for (int i = 0; i < 200; i++) { int status = 0; pid_t result = waitpid((pid_t)pid, &status, WNOHANG); if (result == (pid_t)pid || (result < 0 && errno == ECHILD)) break; usleep(10000); }
    }
    _exit(0);
}
static void installSignalHandler(int number) {
    struct sigaction action; memset(&action, 0, sizeof(action)); action.sa_handler = handleTerminationSignal; sigemptyset(&action.sa_mask); action.sa_flags = 0; sigaction(number, &action, NULL);
}

@implementation StoryOSLauncherDelegate
- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    (void)notification; gTerminating = NO; gCaptureDiagnostics = YES; gDiagnostics = [NSMutableData data]; startPrimary();
}
- (BOOL)applicationShouldHandleReopen:(NSApplication *)sender hasVisibleWindows:(BOOL)flag {
    (void)sender; (void)flag; if (gTerminating) return NO; if (gPrimary && gPrimary.isRunning) { startReopenHelper(); return YES; } return NO;
}
- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication *)sender {
    (void)sender; if (gTerminating) return NSTerminateNow; gTerminating = YES; gCaptureDiagnostics = NO;
    NSTask *task = gPrimary; gPrimary = nil; if (task && task.isRunning) { [task terminate]; [task waitUntilExit]; }
    for (NSTask *helper in [gHelpers copy]) { if (helper.isRunning) [helper terminate]; }
    return NSTerminateNow;
}
- (BOOL)applicationSupportsSecureRestorableState:(NSApplication *)app { (void)app; return YES; }
@end

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        (void)argc; (void)argv; gHelpers = [NSMutableSet set];
        NSArray<NSString *> *cli = [NSProcessInfo processInfo].arguments; NSMutableArray<NSString *> *passed = [NSMutableArray array];
        for (NSUInteger i = 1; i < cli.count; i++) { NSString *arg = cli[i]; if ([arg hasPrefix:@"-psn_"]) continue; [passed addObject:arg]; }
        gServerArgs = passed;
        NSString *resources = [[NSBundle mainBundle] resourcePath]; if (!resources) { fprintf(stderr, "StoryOS launcher: resource path missing\n"); return 2; }
        gNodePath = [resources stringByAppendingPathComponent:@"runtime/node"];
        gScriptPath = [resources stringByAppendingPathComponent:@"app/storyos-server.mjs"];
        NSApplication *app = [NSApplication sharedApplication];
        StoryOSLauncherDelegate *delegate = [[StoryOSLauncherDelegate alloc] init]; app.delegate = delegate;
        [app setActivationPolicy:NSApplicationActivationPolicyRegular];
        installSignalHandler(SIGTERM); installSignalHandler(SIGINT); installSignalHandler(SIGHUP);
        [app run];
    }
    return 0;
}
