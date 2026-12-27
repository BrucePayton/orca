#import <Foundation/Foundation.h>
#import <IOKit/ps/IOPowerSources.h>
#import <IOKit/ps/IOPSKeys.h>
#include <sys/stat.h>
#include <unistd.h>

#define STATE "/private/var/db/local.orca.mobile-power"
#define REQUEST STATE "/request"
#define OWNED STATE "/owned"

static BOOL safePower(NSInteger charge, NSInteger maximum, NSInteger thermal) {
    return thermal >= NSProcessInfoThermalStateNominal && thermal < NSProcessInfoThermalStateSerious &&
           maximum > 0 && charge >= 0 && charge <= maximum && (double)charge / maximum > 0.20;
}

static BOOL checkPower(void) {
    NSProcessInfoThermalState thermal = NSProcessInfo.processInfo.thermalState;
    if (thermal >= NSProcessInfoThermalStateSerious) {
        puts("thermal-pressure");
        return NO;
    }
    id info = CFBridgingRelease(IOPSCopyPowerSourcesInfo());
    NSArray *sources = info ? CFBridgingRelease(IOPSCopyPowerSourcesList((__bridge CFTypeRef)info)) : nil;
    for (id source in sources) {
        NSDictionary *d = (__bridge NSDictionary *)IOPSGetPowerSourceDescription(
            (__bridge CFTypeRef)info, (__bridge CFTypeRef)source);
        if (![d[@kIOPSTypeKey] isEqual:@kIOPSInternalBatteryType]) continue;
        NSString *state = d[@kIOPSPowerSourceStateKey];
        BOOL battery = [state isEqual:@kIOPSBatteryPowerValue];
        if (!battery && ![state isEqual:@kIOPSACPowerValue]) break;
        NSNumber *charge = d[@kIOPSCurrentCapacityKey], *maximum = d[@kIOPSMaxCapacityKey];
        if (!charge || !maximum) break;
        BOOL ok = safePower(charge.integerValue, maximum.integerValue, thermal);
        printf("%s power=%s charge=%ld/%ld thermal=%ld\n", ok ? "safe" : "paused",
               battery ? "battery" : "AC", (long)charge.integerValue, (long)maximum.integerValue, (long)thermal);
        return ok;
    }
    puts("battery-unavailable");
    return NO;
}

static BOOL freshRequest(void) {
    struct stat st;
    if (lstat(REQUEST, &st) || !S_ISREG(st.st_mode) || st.st_uid == 0) return NO;
    double age = difftime(time(NULL), st.st_mtime);
    return age >= 0 && age < 20 && age < NSProcessInfo.processInfo.systemUptime;
}

static NSString *pmset(NSArray<NSString *> *args) {
    NSTask *task = [NSTask new];
    task.executableURL = [NSURL fileURLWithPath:@"/usr/bin/pmset"];
    task.arguments = args;
    NSPipe *pipe = [NSPipe pipe];
    task.standardOutput = pipe;
    if (![task launchAndReturnError:NULL]) return nil;
    NSData *data = [pipe.fileHandleForReading readDataToEndOfFile];
    [task waitUntilExit];
    return task.terminationStatus == 0 ? [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] : nil;
}

static NSInteger sleepDisabled(void) {
    for (NSString *line in [pmset(@[@"-g"]) componentsSeparatedByString:@"\n"]) {
        NSScanner *scanner = [NSScanner scannerWithString:line];
        NSInteger value;
        if ([scanner scanString:@"SleepDisabled" intoString:NULL] &&
            [scanner scanInteger:&value] && scanner.isAtEnd) return value;
    }
    return -1;
}

typedef enum { Leave, Acquire, Release, Forget } Change;
static Change transition(BOOL wanted, BOOL owned, NSInteger disabled) {
    if (disabled == 0) return owned ? Forget : (wanted ? Acquire : Leave);
    if (disabled == 1 && owned && !wanted) return Release;
    return Leave;
}

// Journal ownership before changing the persistent setting so launchd can recover after a crash.
static int reconcile(BOOL wanted) {
    BOOL owned = access(OWNED, F_OK) == 0;
    if (!wanted && !owned) return 0;
    NSInteger disabled = sleepDisabled();
    if (disabled != 0 && disabled != 1) return 1;
    switch (transition(wanted, owned, disabled)) {
        case Acquire:
            if (![@"orca" writeToFile:@OWNED atomically:YES encoding:NSUTF8StringEncoding error:NULL]) return 1;
            return pmset(@[@"-a", @"disablesleep", @"1"]) && sleepDisabled() == 1 ? 0 : 1;
        case Release:
            if (!pmset(@[@"-a", @"disablesleep", @"0"]) || sleepDisabled() != 0) return 1;
            return unlink(OWNED) == 0 ? 0 : 1;
        case Forget:
            return unlink(OWNED) == 0 ? 0 : 1;
        case Leave:
            return 0;
    }
}

int main(int argc, const char **argv) {
    @autoreleasepool {
        if (argc != 2) return 2;
        if (!strcmp(argv[1], "probe")) return checkPower() ? 0 : 1;
        if (!strcmp(argv[1], "status")) {
            printf("SleepDisabled=%ld requested=%d owned=%d\n", (long)sleepDisabled(),
                   freshRequest(), access(OWNED, F_OK) == 0);
            return 0;
        }
        if (geteuid() != 0) return 2;
        if (!strcmp(argv[1], "release")) return reconcile(NO);
        if (!strcmp(argv[1], "apply")) return reconcile(freshRequest() && checkPower());
        return 2;
    }
}
