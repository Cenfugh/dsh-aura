/*
 * dsh-aura macOS BLE bridge.
 *
 * CoreBluetooth is not reachable from Node without a native dependency, so the
 * Host plugin spawns this small helper.  It speaks newline-delimited JSON on
 * stdin/stdout and exposes exactly what BlePort needs: find the MADE90 exposed
 * by the system Bluetooth HID link, subscribe to the vendor notify endpoint,
 * and forward MG packets to the vendor write endpoint.
 *
 * Build: clang -fobjc-arc -O2 -framework Foundation -framework CoreBluetooth \
 *          -o dsh-aura-ble-bridge dsh-aura-ble-bridge.m
 */
#import <Foundation/Foundation.h>
#import <CoreBluetooth/CoreBluetooth.h>

static NSString *const ServiceUUIDString = @"00003854-0000-1000-8000-00805f9b34fb";
static NSString *const WriteUUIDString = @"00003855-0000-1000-8000-00805f9b34fb";
static NSString *const NotifyUUIDString = @"00003856-0000-1000-8000-00805f9b34fb";
static NSString *const DeviceNameHint = @"MADE90";

static BOOL uuidMatches(CBUUID *uuid, NSString *shortHex) {
    NSString *value = [uuid.UUIDString uppercaseString];
    if ([value isEqualToString:shortHex]) return YES;
    return [value isEqualToString:[NSString stringWithFormat:
                                  @"0000%@-0000-1000-8000-00805F9B34FB", shortHex]];
}

static void sendJSON(NSDictionary *object) {
    NSError *error = nil;
    NSData *data = [NSJSONSerialization dataWithJSONObject:object options:0 error:&error];
    if (!data) return;
    fwrite(data.bytes, 1, data.length, stdout);
    fputc('\n', stdout);
    fflush(stdout);
}

static void sendEvent(NSString *name, NSDictionary *fields) {
    NSMutableDictionary *message = [NSMutableDictionary dictionaryWithObject:name forKey:@"event"];
    if (fields) [message addEntriesFromDictionary:fields];
    sendJSON(message);
}

static void replyOK(NSNumber *requestId, NSDictionary *fields) {
    NSMutableDictionary *message = [NSMutableDictionary dictionaryWithObjectsAndKeys:
                                    requestId, @"id", @YES, @"ok", nil];
    if (fields) [message addEntriesFromDictionary:fields];
    sendJSON(message);
}

static void replyError(NSNumber *requestId, NSString *message) {
    sendJSON(@{ @"id": requestId, @"ok": @NO, @"error": message ?: @"unknown error" });
}

static NSString *hexString(NSData *data) {
    if (!data) return @"";
    const unsigned char *bytes = data.bytes;
    NSMutableString *out = [NSMutableString stringWithCapacity:data.length * 2];
    for (NSUInteger i = 0; i < data.length; i++) {
        [out appendFormat:@"%02x", bytes[i]];
    }
    return out;
}

static NSData *dataFromHex(NSString *hex) {
    NSMutableString *clean = [hex mutableCopy];
    if (!clean) return nil;
    [clean replaceOccurrencesOfString:@" " withString:@"" options:0 range:NSMakeRange(0, clean.length)];
    if (clean.length == 0 || (clean.length % 2) != 0) return nil;
    NSMutableData *data = [NSMutableData dataWithCapacity:clean.length / 2];
    for (NSUInteger i = 0; i < clean.length; i += 2) {
        unsigned int byte = 0;
        NSScanner *scanner = [NSScanner scannerWithString:[clean substringWithRange:NSMakeRange(i, 2)]];
        if (![scanner scanHexInt:&byte]) return nil;
        unsigned char value = (unsigned char)byte;
        [data appendBytes:&value length:1];
    }
    return data;
}

static NSString *stateName(CBManagerState state) {
    switch (state) {
        case CBManagerStateUnknown: return @"unknown";
        case CBManagerStateResetting: return @"resetting";
        case CBManagerStateUnsupported: return @"unsupported";
        case CBManagerStateUnauthorized: return @"unauthorized";
        case CBManagerStatePoweredOff: return @"poweredOff";
        case CBManagerStatePoweredOn: return @"poweredOn";
        default: return @"unknown";
    }
}

@interface AuraBleBridge : NSObject <CBCentralManagerDelegate, CBPeripheralDelegate>
@property (nonatomic) CBCentralManager *central;
@property (nonatomic) NSMutableData *stdinBuffer;
@property (nonatomic) CBPeripheral *candidate;
@property (nonatomic) CBPeripheral *peripheral;
@property (nonatomic) CBCharacteristic *writeCharacteristic;
@property (nonatomic) CBCharacteristic *notifyCharacteristic;
@property (nonatomic) BOOL scanning;
@property (nonatomic) BOOL connecting;
@property (nonatomic) BOOL ready;
@property (nonatomic) NSNumber *connectRequestID;
@property (nonatomic) NSNumber *writeRequestID;
@property (nonatomic) NSString *lastError;
@property (nonatomic) NSTimeInterval nextScanAt;
@end

@implementation AuraBleBridge

- (instancetype)init {
    self = [super init];
    if (self) {
        _stdinBuffer = [NSMutableData data];
        _nextScanAt = 0;
    }
    return self;
}

- (void)start {
    [[NSNotificationCenter defaultCenter] addObserver:self
                                             selector:@selector(stdinAvailable:)
                                                 name:NSFileHandleReadCompletionNotification
                                               object:nil];
    [[NSFileHandle fileHandleWithStandardInput] readInBackgroundAndNotify];
    self.central = [[CBCentralManager alloc] initWithDelegate:self
                                                        queue:nil
                                                      options:@{
        CBCentralManagerOptionShowPowerAlertKey: @NO,
    }];
    sendEvent(@"hello", @{ @"version": @1 });
}

- (NSDictionary *)deviceDictionaryForPeripheral:(CBPeripheral *)peripheral {
    if (!peripheral) return nil;
    return @{
        @"id": peripheral.identifier.UUIDString,
        @"name": peripheral.name ?: @"",
    };
}

- (NSDictionary *)statusDictionary {
    NSMutableDictionary *status = [NSMutableDictionary dictionary];
    status[@"state"] = stateName(self.central.state);
    status[@"ready"] = @(self.ready);
    status[@"connecting"] = @(self.connecting);
    NSDictionary *device = [self deviceDictionaryForPeripheral:self.candidate];
    if (device) status[@"device"] = device;
    if (self.lastError) status[@"lastError"] = self.lastError;
    return status;
}

- (void)refreshConnectedDevices {
    if (self.central.state != CBManagerStatePoweredOn) return;
    NSArray<CBPeripheral *> *connected = [self.central retrieveConnectedPeripheralsWithServices:@[
        [CBUUID UUIDWithString:ServiceUUIDString],
    ]];
    for (CBPeripheral *peripheral in connected) {
        NSString *name = peripheral.name ?: @"";
        if ([name rangeOfString:DeviceNameHint options:NSCaseInsensitiveSearch].location != NSNotFound) {
            if (self.candidate != peripheral && !self.connecting && !self.ready) {
                self.candidate = peripheral;
                sendEvent(@"device", @{ @"device": [self deviceDictionaryForPeripheral:peripheral] });
            }
            break;
        }
    }
}

- (void)startScanIfNeeded {
    if (self.central.state != CBManagerStatePoweredOn) return;
    if (self.scanning || self.connecting || self.ready || self.candidate) return;
    if ([NSDate date].timeIntervalSince1970 < self.nextScanAt) return;
    self.nextScanAt = [NSDate date].timeIntervalSince1970 + 4.0;
    self.scanning = YES;
    [self.central scanForPeripheralsWithServices:@[[CBUUID UUIDWithString:ServiceUUIDString]]
                                        options:@{
        CBCentralManagerScanOptionAllowDuplicatesKey: @NO,
    }];
    __weak AuraBleBridge *weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(3.5 * NSEC_PER_SEC)),
                   dispatch_get_main_queue(), ^{
        AuraBleBridge *strongSelf = weakSelf;
        if (!strongSelf || !strongSelf.scanning) return;
        [strongSelf.central stopScan];
        strongSelf.scanning = NO;
    });
}

- (void)centralManagerDidUpdateState:(CBCentralManager *)central {
    sendEvent(@"state", @{ @"state": stateName(central.state) });
    if (central.state == CBManagerStatePoweredOn) {
        [self refreshConnectedDevices];
    } else {
        self.candidate = nil;
        if (self.connecting) [self failConnect:[NSString stringWithFormat:@"Bluetooth state became %@", stateName(central.state)]];
    }
}

- (void)centralManager:(CBCentralManager *)central
    didDiscoverPeripheral:(CBPeripheral *)peripheral
        advertisementData:(NSDictionary<NSString *, id> *)advertisementData
                     RSSI:(NSNumber *)RSSI {
    NSString *localName = advertisementData[CBAdvertisementDataLocalNameKey];
    NSString *name = peripheral.name ?: (localName ?: @"");
    if ([name rangeOfString:DeviceNameHint options:NSCaseInsensitiveSearch].location == NSNotFound) return;
    if (self.connecting || self.ready) return;
    [central stopScan];
    self.scanning = NO;
    self.candidate = peripheral;
    sendEvent(@"device", @{ @"device": [self deviceDictionaryForPeripheral:peripheral] });
}

- (void)failConnect:(NSString *)reason {
    self.connecting = NO;
    self.lastError = reason;
    NSNumber *requestId = self.connectRequestID;
    self.connectRequestID = nil;
    if (requestId) replyError(requestId, reason);
    sendEvent(@"connectError", @{ @"error": reason ?: @"unknown error" });
}

- (void)handleConnectWithID:(NSNumber *)requestId {
    if (self.ready) {
        replyOK(requestId, @{ @"device": [self deviceDictionaryForPeripheral:self.candidate] ?: @{} });
        return;
    }
    if (self.connecting) {
        replyError(requestId, @"a BLE connection is already in progress");
        return;
    }
    [self refreshConnectedDevices];
    if (!self.candidate) {
        [self startScanIfNeeded];
        replyError(requestId, @"no supported BLE device is available");
        return;
    }
    self.connecting = YES;
    self.connectRequestID = requestId;
    self.lastError = nil;
    self.peripheral = self.candidate;
    self.peripheral.delegate = self;
    [self.central connectPeripheral:self.peripheral options:nil];
    __weak AuraBleBridge *weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(12.0 * NSEC_PER_SEC)),
                   dispatch_get_main_queue(), ^{
        AuraBleBridge *strongSelf = weakSelf;
        if (!strongSelf || !strongSelf.connecting) return;
        [strongSelf.central cancelPeripheralConnection:strongSelf.peripheral];
        [strongSelf failConnect:@"BLE connection timed out"];
    });
}

- (void)centralManager:(CBCentralManager *)central didConnectPeripheral:(CBPeripheral *)peripheral {
    sendEvent(@"connected", @{ @"device": [self deviceDictionaryForPeripheral:peripheral] });
    [peripheral discoverServices:@[[CBUUID UUIDWithString:ServiceUUIDString]]];
}

- (void)centralManager:(CBCentralManager *)central
    didFailToConnectPeripheral:(CBPeripheral *)peripheral
                         error:(NSError *)error {
    [self failConnect:[NSString stringWithFormat:@"BLE connect failed: %@",
                       error.localizedDescription ?: @"unknown error"]];
}

- (void)centralManager:(CBCentralManager *)central
    didDisconnectPeripheral:(CBPeripheral *)peripheral
                      error:(NSError *)error {
    BOOL wasReady = self.ready;
    self.ready = NO;
    self.writeCharacteristic = nil;
    self.notifyCharacteristic = nil;
    [self.peripheral setDelegate:nil];
    self.peripheral = nil;
    if (self.candidate == peripheral) self.candidate = nil;
    if (self.connecting) {
        [self failConnect:@"BLE device disconnected while connecting"];
    }
    if (self.writeRequestID) {
        NSNumber *requestId = self.writeRequestID;
        self.writeRequestID = nil;
        replyError(requestId, @"BLE device disconnected during write");
    }
    if (wasReady) {
        sendEvent(@"disconnected", @{ @"error": error.localizedDescription ?: @"" });
    }
}

- (void)peripheral:(CBPeripheral *)peripheral didDiscoverServices:(NSError *)error {
    if (error) {
        [self failConnect:[NSString stringWithFormat:@"service discovery failed: %@",
                           error.localizedDescription]];
        return;
    }
    CBService *vendorService = nil;
    for (CBService *service in peripheral.services ?: @[]) {
        if (uuidMatches(service.UUID, @"3854")) {
            vendorService = service;
            break;
        }
    }
    if (!vendorService) {
        [self failConnect:@"MADE90 vendor GATT service was not found"];
        return;
    }
    [peripheral discoverCharacteristics:nil forService:vendorService];
}

- (void)peripheral:(CBPeripheral *)peripheral
    didDiscoverCharacteristicsForService:(CBService *)service
                                   error:(NSError *)error {
    if (error) {
        [self failConnect:[NSString stringWithFormat:@"characteristic discovery failed: %@",
                           error.localizedDescription]];
        return;
    }
    for (CBCharacteristic *characteristic in service.characteristics ?: @[]) {
        if (uuidMatches(characteristic.UUID, @"3855")) self.writeCharacteristic = characteristic;
        if (uuidMatches(characteristic.UUID, @"3856")) self.notifyCharacteristic = characteristic;
    }
    if (!self.writeCharacteristic || !self.notifyCharacteristic) {
        [self failConnect:@"MADE90 lighting characteristics were not found"];
        return;
    }
    [peripheral setNotifyValue:YES forCharacteristic:self.notifyCharacteristic];
}

- (void)peripheral:(CBPeripheral *)peripheral
    didUpdateNotificationStateForCharacteristic:(CBCharacteristic *)characteristic
                                          error:(NSError *)error {
    if (characteristic != self.notifyCharacteristic) return;
    if (error) {
        [self failConnect:[NSString stringWithFormat:@"notification subscription failed: %@",
                           error.localizedDescription]];
        return;
    }
    if (!characteristic.isNotifying) {
        [self failConnect:@"notification subscription was not enabled"];
        return;
    }
    if (self.connecting) {
        self.connecting = NO;
        self.ready = YES;
        NSNumber *requestId = self.connectRequestID;
        self.connectRequestID = nil;
        replyOK(requestId, @{ @"device": [self deviceDictionaryForPeripheral:self.candidate] ?: @{} });
    }
}

- (void)peripheral:(CBPeripheral *)peripheral
    didUpdateValueForCharacteristic:(CBCharacteristic *)characteristic
                              error:(NSError *)error {
    if (characteristic != self.notifyCharacteristic) return;
    if (error) {
        sendEvent(@"notificationError", @{ @"error": error.localizedDescription ?: @"unknown error" });
        return;
    }
    sendEvent(@"notification", @{ @"hex": hexString(characteristic.value) });
}

- (void)handleWriteMessage:(NSDictionary *)message requestID:(NSNumber *)requestId {
    if (!self.ready || !self.peripheral || !self.writeCharacteristic) {
        replyError(requestId, @"BLE device is not connected");
        return;
    }
    NSData *data = dataFromHex(message[@"hex"]);
    if (!data) {
        replyError(requestId, @"invalid hex payload");
        return;
    }
    BOOL withoutResponse = [message[@"withoutResponse"] boolValue];
    CBCharacteristicWriteType type = withoutResponse
        ? CBCharacteristicWriteWithoutResponse
        : CBCharacteristicWriteWithResponse;
    NSUInteger maximum = [self.peripheral maximumWriteValueLengthForType:type];
    if (data.length > maximum) {
        replyError(requestId, [NSString stringWithFormat:@"payload is %lu bytes, maximum is %lu",
                               (unsigned long)data.length, (unsigned long)maximum]);
        return;
    }
    if (!withoutResponse && self.writeRequestID) {
        replyError(requestId, @"another BLE write is still in flight");
        return;
    }
    if (withoutResponse) {
        [self.peripheral writeValue:data forCharacteristic:self.writeCharacteristic type:type];
        replyOK(requestId, nil);
        return;
    }
    self.writeRequestID = requestId;
    [self.peripheral writeValue:data forCharacteristic:self.writeCharacteristic type:type];
}

- (void)peripheral:(CBPeripheral *)peripheral
    didWriteValueForCharacteristic:(CBCharacteristic *)characteristic
                              error:(NSError *)error {
    if (characteristic != self.writeCharacteristic || !self.writeRequestID) return;
    NSNumber *requestId = self.writeRequestID;
    self.writeRequestID = nil;
    if (error) {
        replyError(requestId, [NSString stringWithFormat:@"BLE write failed: %@",
                               error.localizedDescription]);
    } else {
        replyOK(requestId, nil);
    }
}

- (void)handleRequest:(NSDictionary *)message {
    NSNumber *requestId = message[@"id"];
    NSString *op = message[@"op"];
    if (![requestId isKindOfClass:[NSNumber class]] || ![op isKindOfClass:[NSString class]]) return;

    if ([op isEqualToString:@"status"]) {
        if (self.central.state == CBManagerStatePoweredOn) {
            [self refreshConnectedDevices];
            if (!self.candidate) [self startScanIfNeeded];
        }
        replyOK(requestId, [self statusDictionary]);
    } else if ([op isEqualToString:@"connect"]) {
        [self handleConnectWithID:requestId];
    } else if ([op isEqualToString:@"write"]) {
        [self handleWriteMessage:message requestID:requestId];
    } else if ([op isEqualToString:@"disconnect"]) {
        if (self.peripheral) [self.central cancelPeripheralConnection:self.peripheral];
        replyOK(requestId, nil);
    } else if ([op isEqualToString:@"scan"]) {
        [self startScanIfNeeded];
        replyOK(requestId, [self statusDictionary]);
    } else {
        replyError(requestId, [NSString stringWithFormat:@"unknown op: %@", op]);
    }
}

- (void)stdinAvailable:(NSNotification *)notification {
    NSData *data = notification.userInfo[NSFileHandleNotificationDataItem];
    if (data.length == 0) {
        exit(0);
    }
    [self.stdinBuffer appendData:data];
    while (YES) {
        NSRange newline = [self.stdinBuffer rangeOfData:[NSData dataWithBytes:"\n" length:1]
                                                options:0
                                                  range:NSMakeRange(0, self.stdinBuffer.length)];
        if (newline.location == NSNotFound) break;
        NSData *line = [self.stdinBuffer subdataWithRange:NSMakeRange(0, newline.location)];
        [self.stdinBuffer replaceBytesInRange:NSMakeRange(0, newline.location + 1) withBytes:NULL length:0];
        if (line.length == 0) continue;
        NSError *jsonError = nil;
        id parsed = [NSJSONSerialization JSONObjectWithData:line options:0 error:&jsonError];
        if ([parsed isKindOfClass:[NSDictionary class]]) [self handleRequest:parsed];
    }
    [[NSFileHandle fileHandleWithStandardInput] readInBackgroundAndNotify];
}

@end

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        AuraBleBridge *bridge = [[AuraBleBridge alloc] init];
        [bridge start];
        [[NSRunLoop currentRunLoop] run];
    }
    return 0;
}
