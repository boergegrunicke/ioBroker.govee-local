import { expect } from 'chai';
import sinon from 'sinon';
import { GoveeServiceTestHelper } from '../../test/helpers/goveeServiceTestHelper';
import { GoveeService } from '../lib/goveeService';

describe('GoveeService scanMode logic', () => {
    let service: GoveeService;
    let options: any;

    beforeEach(() => {
        options = {
            interface: '127.0.0.1',
            searchInterval: 60,
            deviceStatusRefreshInterval: 60,
            logger: GoveeServiceTestHelper.createMockLogger(),
            manualIpAddresses: ['192.168.1.50'],
        };
    });

    afterEach(() => {
        if (service) {
            service.stop();
        }
        GoveeServiceTestHelper.cleanup();
    });

    it('should not start scan or interval if scanMode is never, but add manual devices', () => {
        options.scanMode = 'never';
        service = new GoveeService(options);
        const sendScanSpy = sinon.spy(service, 'sendScan');
        GoveeServiceTestHelper.stubSocketMethods(service);
        service.start();
        // No scan should be triggered
        sinon.assert.notCalled(sendScanSpy);
        // Manual device should be present
        const devices = service.getDevices();
        expect(devices['192.168.1.50']).to.equal('Manual_192_168_1_50');
    });

    it('should call sendScan once if scanMode is once', () => {
        options.scanMode = 'once';
        service = new GoveeService(options);
        const sendScanSpy = sinon.spy(service, 'sendScan');
        GoveeServiceTestHelper.stubSocketMethods(service);
        service.start();
        sinon.assert.calledOnce(sendScanSpy);
    });

    it('should start scan interval if scanMode is interval', () => {
        options.scanMode = 'interval';
        // Distinct from deviceStatusRefreshInterval (60s) so the scan timer can be identified below
        options.searchInterval = 5;
        // Inject a controllable setInterval instead of waiting on the real clock: the registered
        // callback is driven by hand, so the test cannot flake when the machine is under load.
        const timers: { callback: () => void; ms: number }[] = [];
        options.setInterval = (callback: () => void, ms: number) => {
            timers.push({ callback, ms });
            return timers.length;
        };
        options.clearInterval = () => {};
        service = new GoveeService(options);
        const sendScanSpy = sinon.spy(service, 'sendScan');
        GoveeServiceTestHelper.stubSocketMethods(service);
        service.start();

        const scanTimer = timers.find(timer => timer.ms === 5000);
        expect(scanTimer, 'a scan interval should be registered for searchInterval').to.not.be.undefined;
        // Every tick of that interval must trigger another scan
        scanTimer!.callback();
        scanTimer!.callback();
        expect(sendScanSpy.callCount).to.equal(2);
    });
});

describe('GoveeService', () => {
    let service: GoveeService;
    let options: any;

    beforeEach(() => {
        options = GoveeServiceTestHelper.createDefaultOptions();
        service = new GoveeService(options);
    });

    afterEach(() => {
        service.stop();
        GoveeServiceTestHelper.cleanup();
    });

    it('should instantiate with options', () => {
        expect(service).to.be.instanceOf(GoveeService);
    });

    it('should return empty devices initially', () => {
        expect(service.getDevices()).to.deep.equal({});
    });

    it('should call logger.error on UDP error', done => {
        service.start(); // Error-Listener aktivieren
        const logger = options.logger;
        // Fehler abfangen, damit Mocha nicht abbricht
        (service as any).socket.on('error', () => {
            expect(logger.error.calledWithMatch('test error')).to.be.true;
            done();
        });
        (service as any).socket.emit('error', new Error('test error'));
    });

    it('should add device on scan message', () => {
        // Die Klasse erwartet mindestens ein weiteres Feld außer 'device' in data
        const msg = {
            msg: {
                cmd: 'scan',
                data: { device: 'TestDevice', foo: 'bar' },
            },
        };
        const buf = Buffer.from(JSON.stringify(msg));
        (service as any).onUdpMessage(buf, {
            address: '1.2.3.4',
            port: 1234,
        } as any);
        expect(service.getDevices()).to.have.property('1.2.3.4');
    });

    it('should log devStatus if extendedLogging is true', () => {
        options.extendedLogging = true;
        service = new GoveeService(options);
        const logger = options.logger;
        (service as any).devices['1.2.3.4'] = 'TestDevice';
        const msg = {
            msg: {
                cmd: 'devStatus',
                data: { foo: 'bar' },
            },
        };
        const buf = Buffer.from(JSON.stringify(msg));
        (service as any).onUdpMessage(buf, {
            address: '1.2.3.4',
            port: 1234,
        } as any);
        expect(logger.info.calledWithMatch('device status message data')).to.be.true;
    });

    // Test removed: Service does not log errors for unknown messages

    it('should emit deviceDiscovered event on scan message', done => {
        service.on('deviceDiscovered', data => {
            expect(data.ip).to.equal('1.2.3.4');
            expect(data.deviceName).to.equal('TestDevice');
            done();
        });

        const msg = {
            msg: {
                cmd: 'scan',
                data: { device: 'TestDevice' },
            },
        };
        const buf = Buffer.from(JSON.stringify(msg));
        (service as any).onUdpMessage(buf, {
            address: '1.2.3.4',
            port: 1234,
        } as any);
    });

    it('should emit deviceStatusUpdate event on devStatus message', done => {
        (service as any).devices['1.2.3.4'] = 'TestDevice';

        service.on('deviceStatusUpdate', data => {
            expect(data.deviceName).to.equal('TestDevice');
            expect(data.ip).to.equal('1.2.3.4');
            expect(data.status.onOff).to.be.true;
            expect(data.status.brightness).to.equal(75);
            expect(data.status.color).to.equal('#FF0000');
            expect(data.status.colorTemInKelvin).to.equal(3000);
            done();
        });

        const msg = {
            msg: {
                cmd: 'devStatus',
                data: {
                    onOff: 1,
                    brightness: 75,
                    color: { r: 255, g: 0, b: 0 },
                    colorTemInKelvin: 3000,
                },
            },
        };
        const buf = Buffer.from(JSON.stringify(msg));
        (service as any).onUdpMessage(buf, {
            address: '1.2.3.4',
            port: 1234,
        } as any);
    });

    describe('Command Sending', () => {
        beforeEach(() => {
            // Mock the socket send method
            sinon.stub((service as any).socket, 'send');
        });

        it('should send turn command with correct format', () => {
            service.sendTurnCommand('192.168.1.100', true);

            const expectedMessage = { msg: { cmd: 'turn', data: { value: 1 } } };
            const sendSpy = (service as any).socket.send as sinon.SinonStub;

            expect(sendSpy.calledOnce).to.be.true;
            const sentBuffer = sendSpy.getCall(0).args[0];
            expect(JSON.parse(sentBuffer.toString())).to.deep.equal(expectedMessage);
        });

        it('should send brightness command with correct format', () => {
            service.sendBrightnessCommand('192.168.1.100', 75);

            const expectedMessage = {
                msg: { cmd: 'brightness', data: { value: 75 } },
            };
            const sendSpy = (service as any).socket.send as sinon.SinonStub;

            expect(sendSpy.calledOnce).to.be.true;
            const sentBuffer = sendSpy.getCall(0).args[0];
            expect(JSON.parse(sentBuffer.toString())).to.deep.equal(expectedMessage);
        });

        it('should send color command with correct RGB format', () => {
            service.sendColorCommand('192.168.1.100', '#FF0000');

            const expectedMessage = {
                msg: { cmd: 'colorwc', data: { color: { r: 255, g: 0, b: 0 } } },
            };
            const sendSpy = (service as any).socket.send as sinon.SinonStub;

            expect(sendSpy.calledOnce).to.be.true;
            const sentBuffer = sendSpy.getCall(0).args[0];
            expect(JSON.parse(sentBuffer.toString())).to.deep.equal(expectedMessage);
        });

        it('should send color temperature command with correct format', () => {
            service.sendColorTempCommand('192.168.1.100', 3000);

            const expectedMessage = {
                msg: {
                    cmd: 'colorwc',
                    data: {
                        color: { r: 0, g: 0, b: 0 },
                        colorTemInKelvin: 3000,
                    },
                },
            };
            const sendSpy = (service as any).socket.send as sinon.SinonStub;

            expect(sendSpy.calledOnce).to.be.true;
            const sentBuffer = sendSpy.getCall(0).args[0];
            expect(JSON.parse(sentBuffer.toString())).to.deep.equal(expectedMessage);
        });
    });

    describe('State Change Handling', () => {
        beforeEach(() => {
            sinon.stub(service, 'sendTurnCommand');
            sinon.stub(service, 'sendBrightnessCommand');
            sinon.stub(service, 'sendColorCommand');
            sinon.stub(service, 'sendColorTempCommand');
        });

        it('should handle onOff state change', () => {
            const state = { val: true, ack: false } as ioBroker.State;
            service.handleStateChange('govee-local.0.device.devStatus.onOff', state, '192.168.1.100');

            expect((service.sendTurnCommand as sinon.SinonStub).calledWith('192.168.1.100', true)).to.be.true;
        });

        it('should handle brightness state change', () => {
            const state = { val: 80, ack: false } as ioBroker.State;
            service.handleStateChange('govee-local.0.device.devStatus.brightness', state, '192.168.1.100');

            expect((service.sendBrightnessCommand as sinon.SinonStub).calledWith('192.168.1.100', 80)).to.be.true;
        });

        it('should handle color state change', () => {
            const state = { val: '#00FF00', ack: false } as ioBroker.State;
            service.handleStateChange('govee-local.0.device.devStatus.color', state, '192.168.1.100');

            expect((service.sendColorCommand as sinon.SinonStub).calledWith('192.168.1.100', '#00FF00')).to.be.true;
        });

        it('should handle color temperature state change', () => {
            const state = { val: 4000, ack: false } as ioBroker.State;
            service.handleStateChange('govee-local.0.device.devStatus.colorTemInKelvin', state, '192.168.1.100');

            expect((service.sendColorTempCommand as sinon.SinonStub).calledWith('192.168.1.100', 4000)).to.be.true;
        });

        it('should handle HomeKit-style color temperature (mired) state change', () => {
            const state = { val: 200, ack: false } as ioBroker.State;
            service.handleStateChange('govee-local.0.device.devStatus.colorTemperature', state, '192.168.1.100');

            expect((service.sendColorTempCommand as sinon.SinonStub).calledWith('192.168.1.100', 5000)).to.be.true;
        });

        it('should ignore non-positive mired values for color temperature state change', () => {
            const state = { val: 0, ack: false } as ioBroker.State;
            service.handleStateChange('govee-local.0.device.devStatus.colorTemperature', state, '192.168.1.100');

            expect((service.sendColorTempCommand as sinon.SinonStub).called).to.be.false;
        });

        it('should ignore non-numeric mired values for color temperature state change', () => {
            const state = { val: 'not-a-number', ack: false } as ioBroker.State;
            service.handleStateChange('govee-local.0.device.devStatus.colorTemperature', state, '192.168.1.100');

            expect((service.sendColorTempCommand as sinon.SinonStub).called).to.be.false;
        });
    });

    describe('Error Handling', () => {
        it('should log but not throw on malformed JSON in UDP messages', () => {
            const malformedMessage = Buffer.from('invalid json');
            expect(() => {
                (service as any).onUdpMessage(malformedMessage, {
                    address: '1.2.3.4',
                    port: 1234,
                });
            }).to.not.throw();
            expect(options.logger.error.calledWithMatch('Malformed UDP message')).to.be.true;
        });

        it('should ignore valid JSON without msg.cmd shape', () => {
            const buf = Buffer.from(JSON.stringify({ foo: 1 }));
            expect(() => {
                (service as any).onUdpMessage(buf, { address: '1.2.3.4', port: 1234 });
            }).to.not.throw();
            expect(service.getDevices()).to.deep.equal({});
        });

        it('should allow stop() to be called multiple times', () => {
            service.stop();
            expect(() => service.stop()).to.not.throw();
        });

        it('should emit serviceError and log on socket error', done => {
            service.start();
            service.on('serviceError', error => {
                expect(error.message).to.equal('fatal socket error');
                expect(options.logger.error.calledWithMatch('fatal socket error')).to.be.true;
                done();
            });
            (service as any).socket.emit('error', new Error('fatal socket error'));
        });

        it('should not emit serviceError for socket errors after successful startup', done => {
            GoveeServiceTestHelper.stubSocketMethods(service);
            let serviceErrorEmitted = false;
            service.on('serviceError', () => (serviceErrorEmitted = true));
            service.on('serviceStarted', () => {
                // transient send failure after startup: socket stays open, service keeps working
                (service as any).socket.emit('error', new Error('send EHOSTUNREACH'));
                expect(serviceErrorEmitted).to.be.false;
                expect(options.logger.error.calledWithMatch('send EHOSTUNREACH')).to.be.true;
                done();
            });
            service.start();
        });

        it('should ignore devStatus from unknown devices', () => {
            const msg = {
                msg: {
                    cmd: 'devStatus',
                    data: { onOff: 1, brightness: 50 },
                },
            };
            const buf = Buffer.from(JSON.stringify(msg));

            // Should not emit any events for unknown device
            let eventEmitted = false;
            service.on('deviceStatusUpdate', () => {
                eventEmitted = true;
            });

            (service as any).onUdpMessage(buf, { address: '1.2.3.4', port: 1234 });
            expect(eventEmitted).to.be.false;
        });

        it('should handle missing color data in device status', () => {
            (service as any).devices['1.2.3.4'] = 'TestDevice';

            service.on('deviceStatusUpdate', data => {
                expect(data.status.color).to.match(/^#[0-9A-F]{6}$/);
            });

            const msg = {
                msg: {
                    cmd: 'devStatus',
                    data: {
                        onOff: 1,
                        brightness: 50,
                        color: { r: undefined, g: undefined, b: undefined },
                        colorTemInKelvin: 3000,
                    },
                },
            };
            const buf = Buffer.from(JSON.stringify(msg));
            (service as any).onUdpMessage(buf, { address: '1.2.3.4', port: 1234 });
        });
    });

    // Service Lifecycle tests removed - service does not expose status tracking

    describe('Device Reachability', () => {
        const limit = GoveeService.OFFLINE_AFTER_UNANSWERED_REQUESTS;
        const scanMessage = { msg: { cmd: 'scan', data: { device: 'Lamp', sku: 'H6008' } } };
        const statusMessage = {
            msg: {
                cmd: 'devStatus',
                data: { onOff: 1, brightness: 50, color: { r: 0, g: 0, b: 0 }, colorTemInKelvin: 0 },
            },
        };
        let onlineEvents: { deviceName: string; ip: string; online: boolean }[];

        beforeEach(() => {
            sinon.stub(service, 'requestDeviceStatus');
            onlineEvents = [];
            service.on('deviceOnlineChange', data => onlineEvents.push(data));
        });

        /**
         * Runs a number of refresh cycles without any device answering.
         *
         * @param count How many refresh cycles to run.
         */
        const missRefreshes = (count: number): void => {
            for (let i = 0; i < count; i++) {
                service.refreshAllDevices();
            }
        };

        it('should report a device online once it answers a scan', () => {
            GoveeServiceTestHelper.simulateUdpMessage(service, scanMessage);
            expect(onlineEvents).to.deep.equal([{ deviceName: 'Lamp', ip: '1.2.3.4', online: true }]);
        });

        it('should emit deviceDiscovered before the first deviceOnlineChange', () => {
            const order: string[] = [];
            service.on('deviceDiscovered', () => order.push('discovered'));
            service.on('deviceOnlineChange', () => order.push('online'));
            GoveeServiceTestHelper.simulateUdpMessage(service, scanMessage);
            expect(order).to.deep.equal(['discovered', 'online']);
        });

        it('should not emit again while the device stays online', () => {
            GoveeServiceTestHelper.simulateUdpMessage(service, scanMessage);
            for (let i = 0; i < 5; i++) {
                service.refreshAllDevices();
                GoveeServiceTestHelper.simulateUdpMessage(service, statusMessage);
            }
            expect(onlineEvents).to.have.lengthOf(1);
        });

        it('should stay online while fewer requests than the limit went unanswered', () => {
            GoveeServiceTestHelper.simulateUdpMessage(service, scanMessage);
            // The check runs at the start of each refresh, so the limit is only exceeded one cycle later
            missRefreshes(limit);
            expect(onlineEvents.map(e => e.online)).to.deep.equal([true]);
        });

        it('should report a device offline once the limit of unanswered requests is reached', () => {
            GoveeServiceTestHelper.simulateUdpMessage(service, scanMessage);
            missRefreshes(limit + 1);
            expect(onlineEvents.map(e => e.online)).to.deep.equal([true, false]);
            // ...and only once, even if it stays silent
            missRefreshes(5);
            expect(onlineEvents).to.have.lengthOf(2);
        });

        it('should restart counting after any answer', () => {
            GoveeServiceTestHelper.simulateUdpMessage(service, scanMessage);
            missRefreshes(limit);
            GoveeServiceTestHelper.simulateUdpMessage(service, statusMessage);
            missRefreshes(limit);
            expect(onlineEvents.map(e => e.online)).to.deep.equal([true]);
        });

        it('should report a device online again once it answers', () => {
            GoveeServiceTestHelper.simulateUdpMessage(service, scanMessage);
            missRefreshes(limit + 1);
            GoveeServiceTestHelper.simulateUdpMessage(service, statusMessage);
            expect(onlineEvents.map(e => e.online)).to.deep.equal([true, false, true]);
        });

        it('should report an unreachable manual device offline', () => {
            service.addManualDevices(['192.168.1.50']);
            expect(onlineEvents).to.be.empty;
            missRefreshes(limit + 1);
            expect(onlineEvents).to.deep.equal([
                { deviceName: 'Manual_192_168_1_50', ip: '192.168.1.50', online: false },
            ]);
        });

        it('should report a manual device online once it answers a status request', () => {
            service.addManualDevices(['192.168.1.50']);
            GoveeServiceTestHelper.simulateUdpMessage(service, statusMessage, '192.168.1.50');
            expect(onlineEvents).to.deep.equal([
                { deviceName: 'Manual_192_168_1_50', ip: '192.168.1.50', online: true },
            ]);
        });

        it('should track devices independently', () => {
            GoveeServiceTestHelper.simulateUdpMessage(service, scanMessage, '1.2.3.4');
            GoveeServiceTestHelper.simulateUdpMessage(
                service,
                { msg: { cmd: 'scan', data: { device: 'Lamp2', sku: 'H6008' } } },
                '1.2.3.5',
            );
            for (let i = 0; i <= limit; i++) {
                service.refreshAllDevices();
                GoveeServiceTestHelper.simulateUdpMessage(service, statusMessage, '1.2.3.5');
            }
            expect(onlineEvents.filter(e => !e.online)).to.deep.equal([
                { deviceName: 'Lamp', ip: '1.2.3.4', online: false },
            ]);
        });

        it('should keep a device online after it moved to another IP', () => {
            GoveeServiceTestHelper.simulateUdpMessage(service, scanMessage, '1.2.3.4');
            GoveeServiceTestHelper.simulateUdpMessage(service, scanMessage, '1.2.3.5');
            for (let i = 0; i <= limit + 2; i++) {
                service.refreshAllDevices();
                GoveeServiceTestHelper.simulateUdpMessage(service, statusMessage, '1.2.3.5');
            }
            expect(onlineEvents.filter(e => !e.online)).to.be.empty;
            // The old IP is no longer polled
            const requestStub = service.requestDeviceStatus as sinon.SinonStub;
            expect(requestStub.calledWith('1.2.3.4')).to.be.false;
        });

        it('should hand over reachability when a scan identifies a manual device', () => {
            service.addManualDevices(['192.168.1.50']);
            GoveeServiceTestHelper.simulateUdpMessage(service, statusMessage, '192.168.1.50');
            GoveeServiceTestHelper.simulateUdpMessage(service, scanMessage, '192.168.1.50');
            expect(onlineEvents).to.deep.equal([
                { deviceName: 'Manual_192_168_1_50', ip: '192.168.1.50', online: true },
                { deviceName: 'Manual_192_168_1_50', ip: '192.168.1.50', online: false },
                { deviceName: 'Lamp', ip: '192.168.1.50', online: true },
            ]);
            // The new name goes offline normally
            missRefreshes(limit + 1);
            expect(onlineEvents.at(-1)).to.deep.equal({ deviceName: 'Lamp', ip: '192.168.1.50', online: false });
        });
    });

    it('should not start after it was stopped', () => {
        const bindSpy = sinon.spy((service as any).socket, 'bind');
        service.stop();
        service.start();
        sinon.assert.notCalled(bindSpy);
    });

    describe('Manual IP Configuration', () => {
        it('should add manual devices on initialization', done => {
            const manualIps = ['192.168.1.50', '192.168.1.51'];
            options.manualIpAddresses = manualIps;
            service = new GoveeService(options);

            let discoveredCount = 0;
            service.on('deviceDiscovered', data => {
                discoveredCount++;
                expect(manualIps).to.include(data.ip);
                expect(data.deviceName).to.match(/^Manual_192_168_1_5[01]$/);

                if (discoveredCount === manualIps.length) {
                    const devices = service.getDevices();
                    expect(devices['192.168.1.50']).to.equal('Manual_192_168_1_50');
                    expect(devices['192.168.1.51']).to.equal('Manual_192_168_1_51');
                    done();
                }
            });

            GoveeServiceTestHelper.stubSocketMethodsAsync(service);
            service.start();
        });

        it('should skip empty IP addresses in manual configuration', () => {
            const manualIps = ['192.168.1.50', '', '  ', '192.168.1.51'];
            service.addManualDevices(manualIps);

            const devices = service.getDevices();
            expect(Object.keys(devices)).to.have.lengthOf(2);
            expect(devices['192.168.1.50']).to.equal('Manual_192_168_1_50');
            expect(devices['192.168.1.51']).to.equal('Manual_192_168_1_51');
        });

        it('should trim whitespace from manual IP addresses', () => {
            const manualIps = ['  192.168.1.50  ', '\t192.168.1.51\n'];
            service.addManualDevices(manualIps);

            const devices = service.getDevices();
            expect(devices['192.168.1.50']).to.equal('Manual_192_168_1_50');
            expect(devices['192.168.1.51']).to.equal('Manual_192_168_1_51');
        });

        it('should request device status for manual devices', () => {
            sinon.stub(service, 'requestDeviceStatus');

            const manualIps = ['192.168.1.50', '192.168.1.51'];
            service.addManualDevices(manualIps);

            expect((service.requestDeviceStatus as sinon.SinonStub).calledWith('192.168.1.50')).to.be.true;
            expect((service.requestDeviceStatus as sinon.SinonStub).calledWith('192.168.1.51')).to.be.true;
        });

        it('should validate IP addresses and reject invalid ones', () => {
            const logger = options.logger;
            const invalidIps = [
                'not-an-ip',
                '999.999.999.999',
                '192.168.1',
                '192.168.1.256',
                'hello world',
                '192.168.1.1.1',
                'abc.def.ghi.jkl',
                '192.168.-1.1',
                '',
            ];

            service.addManualDevices(invalidIps);

            const devices = service.getDevices();
            expect(Object.keys(devices)).to.have.lengthOf(0);
            expect(logger.error.called).to.be.true;
        });

        it('should accept valid IP addresses', () => {
            const validIps = ['0.0.0.0', '192.168.1.1', '255.255.255.255', '10.0.0.1', '172.16.0.1'];

            service.addManualDevices(validIps);

            const devices = service.getDevices();
            expect(Object.keys(devices)).to.have.lengthOf(validIps.length);
        });

        it('should filter out invalid IPs from mixed list', () => {
            const mixedIps = ['192.168.1.50', 'invalid', '10.0.0.1', '999.999.999.999', '172.16.0.5'];

            service.addManualDevices(mixedIps);

            const devices = service.getDevices();
            expect(Object.keys(devices)).to.have.lengthOf(3);
            expect(devices['192.168.1.50']).to.equal('Manual_192_168_1_50');
            expect(devices['10.0.0.1']).to.equal('Manual_10_0_0_1');
            expect(devices['172.16.0.5']).to.equal('Manual_172_16_0_5');
        });
    });

    describe('Auto-Discovery Toggle', () => {
        it('should not start search interval when scanMode is never', done => {
            options.scanMode = 'never';
            service = new GoveeService(options);

            GoveeServiceTestHelper.stubSocketMethodsAsync(service);
            service.start();

            setTimeout(() => {
                expect((service as any).searchInterval).to.be.undefined;
                done();
            }, 100);
        });

        it('should start search interval when scanMode is interval', done => {
            options.scanMode = 'interval';
            service = new GoveeService(options);

            GoveeServiceTestHelper.stubSocketMethodsAsync(service);

            service.start();

            setTimeout(() => {
                expect((service as any).searchInterval).to.not.be.undefined;
                done();
            }, 100);
        });

        it('should combine manual devices with auto-discovery when enabled', done => {
            options.manualIpAddresses = ['192.168.1.50'];
            options.scanMode = 'interval';
            service = new GoveeService(options);

            let manualDeviceDiscovered = false;
            service.on('deviceDiscovered', data => {
                if (data.ip === '192.168.1.50') {
                    manualDeviceDiscovered = true;
                }
            });

            GoveeServiceTestHelper.stubSocketMethodsAsync(service);
            service.start();

            setTimeout(() => {
                expect(manualDeviceDiscovered).to.be.true;
                expect((service as any).searchInterval).to.not.be.undefined;
                done();
            }, 100);
        });
    });

    describe('Edge Cases - Command Boundary Values', () => {
        let service: GoveeService;
        let options: any;

        beforeEach(() => {
            options = GoveeServiceTestHelper.createDefaultOptions();
            service = new GoveeService(options);
            sinon.stub((service as any).socket, 'send');
        });

        afterEach(() => {
            service.stop();
            GoveeServiceTestHelper.cleanup();
        });

        describe('Brightness Boundary Values', () => {
            it('should send brightness command with minimum value (0)', () => {
                service.sendBrightnessCommand('192.168.1.100', 0);

                const expectedMessage = {
                    msg: { cmd: 'brightness', data: { value: 0 } },
                };
                const sendSpy = (service as any).socket.send as sinon.SinonStub;

                expect(sendSpy.calledOnce).to.be.true;
                const sentBuffer = sendSpy.getCall(0).args[0];
                expect(JSON.parse(sentBuffer.toString())).to.deep.equal(expectedMessage);
            });

            it('should send brightness command with maximum value (100)', () => {
                service.sendBrightnessCommand('192.168.1.100', 100);

                const expectedMessage = {
                    msg: { cmd: 'brightness', data: { value: 100 } },
                };
                const sendSpy = (service as any).socket.send as sinon.SinonStub;

                expect(sendSpy.calledOnce).to.be.true;
                const sentBuffer = sendSpy.getCall(0).args[0];
                expect(JSON.parse(sentBuffer.toString())).to.deep.equal(expectedMessage);
            });

            it('should send brightness command with negative values (no validation)', () => {
                service.sendBrightnessCommand('192.168.1.100', -50);

                const sendSpy = (service as any).socket.send as sinon.SinonStub;
                expect(sendSpy.calledOnce).to.be.true;
            });

            it('should send brightness command with values exceeding 100 (no validation)', () => {
                service.sendBrightnessCommand('192.168.1.100', 150);

                const sendSpy = (service as any).socket.send as sinon.SinonStub;
                expect(sendSpy.calledOnce).to.be.true;
            });

            it('should send brightness command with float values', () => {
                service.sendBrightnessCommand('192.168.1.100', 50.5);

                const expectedMessage = {
                    msg: { cmd: 'brightness', data: { value: 50.5 } },
                };
                const sendSpy = (service as any).socket.send as sinon.SinonStub;

                expect(sendSpy.calledOnce).to.be.true;
                const sentBuffer = sendSpy.getCall(0).args[0];
                expect(JSON.parse(sentBuffer.toString())).to.deep.equal(expectedMessage);
            });
        });

        describe('Color Temperature Boundary Values', () => {
            it('should send color temperature command with minimum valid value (2000K)', () => {
                service.sendColorTempCommand('192.168.1.100', 2000);

                const expectedMessage = {
                    msg: {
                        cmd: 'colorwc',
                        data: { color: { r: 0, g: 0, b: 0 }, colorTemInKelvin: 2000 },
                    },
                };
                const sendSpy = (service as any).socket.send as sinon.SinonStub;

                expect(sendSpy.calledOnce).to.be.true;
                const sentBuffer = sendSpy.getCall(0).args[0];
                expect(JSON.parse(sentBuffer.toString())).to.deep.equal(expectedMessage);
            });

            it('should send color temperature command with maximum valid value (9000K)', () => {
                service.sendColorTempCommand('192.168.1.100', 9000);

                const expectedMessage = {
                    msg: {
                        cmd: 'colorwc',
                        data: { color: { r: 0, g: 0, b: 0 }, colorTemInKelvin: 9000 },
                    },
                };
                const sendSpy = (service as any).socket.send as sinon.SinonStub;

                expect(sendSpy.calledOnce).to.be.true;
                const sentBuffer = sendSpy.getCall(0).args[0];
                expect(JSON.parse(sentBuffer.toString())).to.deep.equal(expectedMessage);
            });

            it('should send color temperature command below valid range (no validation)', () => {
                service.sendColorTempCommand('192.168.1.100', 1000);

                const sendSpy = (service as any).socket.send as sinon.SinonStub;
                expect(sendSpy.calledOnce).to.be.true;
            });

            it('should send color temperature command above valid range (no validation)', () => {
                service.sendColorTempCommand('192.168.1.100', 10000);

                const sendSpy = (service as any).socket.send as sinon.SinonStub;
                expect(sendSpy.calledOnce).to.be.true;
            });

            it('should send color temperature command with zero value', () => {
                service.sendColorTempCommand('192.168.1.100', 0);

                const sendSpy = (service as any).socket.send as sinon.SinonStub;
                expect(sendSpy.calledOnce).to.be.true;
            });
        });

        describe('Color Boundary Values', () => {
            it('should send color command with pure red (#FF0000)', () => {
                service.sendColorCommand('192.168.1.100', '#FF0000');

                const expectedMessage = {
                    msg: { cmd: 'colorwc', data: { color: { r: 255, g: 0, b: 0 } } },
                };
                const sendSpy = (service as any).socket.send as sinon.SinonStub;

                expect(sendSpy.calledOnce).to.be.true;
                const sentBuffer = sendSpy.getCall(0).args[0];
                expect(JSON.parse(sentBuffer.toString())).to.deep.equal(expectedMessage);
            });

            it('should send color command with pure green (#00FF00)', () => {
                service.sendColorCommand('192.168.1.100', '#00FF00');

                const expectedMessage = {
                    msg: { cmd: 'colorwc', data: { color: { r: 0, g: 255, b: 0 } } },
                };
                const sendSpy = (service as any).socket.send as sinon.SinonStub;

                expect(sendSpy.calledOnce).to.be.true;
                const sentBuffer = sendSpy.getCall(0).args[0];
                expect(JSON.parse(sentBuffer.toString())).to.deep.equal(expectedMessage);
            });

            it('should send color command with pure blue (#0000FF)', () => {
                service.sendColorCommand('192.168.1.100', '#0000FF');

                const expectedMessage = {
                    msg: { cmd: 'colorwc', data: { color: { r: 0, g: 0, b: 255 } } },
                };
                const sendSpy = (service as any).socket.send as sinon.SinonStub;

                expect(sendSpy.calledOnce).to.be.true;
                const sentBuffer = sendSpy.getCall(0).args[0];
                expect(JSON.parse(sentBuffer.toString())).to.deep.equal(expectedMessage);
            });

            it('should send color command with black (#000000)', () => {
                service.sendColorCommand('192.168.1.100', '#000000');

                const expectedMessage = {
                    msg: { cmd: 'colorwc', data: { color: { r: 0, g: 0, b: 0 } } },
                };
                const sendSpy = (service as any).socket.send as sinon.SinonStub;

                expect(sendSpy.calledOnce).to.be.true;
                const sentBuffer = sendSpy.getCall(0).args[0];
                expect(JSON.parse(sentBuffer.toString())).to.deep.equal(expectedMessage);
            });

            it('should send color command with white (#FFFFFF)', () => {
                service.sendColorCommand('192.168.1.100', '#FFFFFF');

                const expectedMessage = {
                    msg: { cmd: 'colorwc', data: { color: { r: 255, g: 255, b: 255 } } },
                };
                const sendSpy = (service as any).socket.send as sinon.SinonStub;

                expect(sendSpy.calledOnce).to.be.true;
                const sentBuffer = sendSpy.getCall(0).args[0];
                expect(JSON.parse(sentBuffer.toString())).to.deep.equal(expectedMessage);
            });

            it('should send color command with 3-digit hex format (#F00)', () => {
                service.sendColorCommand('192.168.1.100', '#F00');

                const expectedMessage = {
                    msg: { cmd: 'colorwc', data: { color: { r: 255, g: 0, b: 0 } } },
                };
                const sendSpy = (service as any).socket.send as sinon.SinonStub;

                expect(sendSpy.calledOnce).to.be.true;
                const sentBuffer = sendSpy.getCall(0).args[0];
                expect(JSON.parse(sentBuffer.toString())).to.deep.equal(expectedMessage);
            });

            it('should send color command with lowercase hex format (#ff0000)', () => {
                service.sendColorCommand('192.168.1.100', '#ff0000');

                const expectedMessage = {
                    msg: { cmd: 'colorwc', data: { color: { r: 255, g: 0, b: 0 } } },
                };
                const sendSpy = (service as any).socket.send as sinon.SinonStub;

                expect(sendSpy.calledOnce).to.be.true;
                const sentBuffer = sendSpy.getCall(0).args[0];
                expect(JSON.parse(sentBuffer.toString())).to.deep.equal(expectedMessage);
            });

            it('should send color command without # prefix', () => {
                service.sendColorCommand('192.168.1.100', 'FF0000');

                const expectedMessage = {
                    msg: { cmd: 'colorwc', data: { color: { r: 255, g: 0, b: 0 } } },
                };
                const sendSpy = (service as any).socket.send as sinon.SinonStub;

                expect(sendSpy.calledOnce).to.be.true;
                const sentBuffer = sendSpy.getCall(0).args[0];
                expect(JSON.parse(sentBuffer.toString())).to.deep.equal(expectedMessage);
            });

            it('should send color command with invalid hex string (defaults to black)', () => {
                service.sendColorCommand('192.168.1.100', '#GGGGGG');

                const expectedMessage = {
                    msg: { cmd: 'colorwc', data: { color: { r: 0, g: 0, b: 0 } } },
                };
                const sendSpy = (service as any).socket.send as sinon.SinonStub;

                expect(sendSpy.calledOnce).to.be.true;
                const sentBuffer = sendSpy.getCall(0).args[0];
                expect(JSON.parse(sentBuffer.toString())).to.deep.equal(expectedMessage);
            });

            it('should send color command with empty hex string (defaults to black)', () => {
                service.sendColorCommand('192.168.1.100', '');

                const expectedMessage = {
                    msg: { cmd: 'colorwc', data: { color: { r: 0, g: 0, b: 0 } } },
                };
                const sendSpy = (service as any).socket.send as sinon.SinonStub;

                expect(sendSpy.calledOnce).to.be.true;
                const sentBuffer = sendSpy.getCall(0).args[0];
                expect(JSON.parse(sentBuffer.toString())).to.deep.equal(expectedMessage);
            });
        });
    });

    describe('Edge Cases - Message Processing', () => {
        let service: GoveeService;
        let options: any;

        beforeEach(() => {
            options = GoveeServiceTestHelper.createDefaultOptions();
            service = new GoveeService(options);
        });

        afterEach(() => {
            service.stop();
            GoveeServiceTestHelper.cleanup();
        });

        describe('Device Status with Extreme Values', () => {
            it('should handle brightness value of 0 in device status', done => {
                (service as any).devices['1.2.3.4'] = 'TestDevice';

                service.on('deviceStatusUpdate', data => {
                    expect(data.status.brightness).to.equal(0);
                    done();
                });

                const msg = {
                    msg: {
                        cmd: 'devStatus',
                        data: {
                            onOff: 0,
                            brightness: 0,
                            color: { r: 0, g: 0, b: 0 },
                            colorTemInKelvin: 2000,
                        },
                    },
                };
                const buf = Buffer.from(JSON.stringify(msg));
                (service as any).onUdpMessage(buf, {
                    address: '1.2.3.4',
                    port: 1234,
                } as any);
            });

            it('should handle brightness value of 100 in device status', done => {
                (service as any).devices['1.2.3.4'] = 'TestDevice';

                service.on('deviceStatusUpdate', data => {
                    expect(data.status.brightness).to.equal(100);
                    done();
                });

                const msg = {
                    msg: {
                        cmd: 'devStatus',
                        data: {
                            onOff: 1,
                            brightness: 100,
                            color: { r: 255, g: 255, b: 255 },
                            colorTemInKelvin: 9000,
                        },
                    },
                };
                const buf = Buffer.from(JSON.stringify(msg));
                (service as any).onUdpMessage(buf, {
                    address: '1.2.3.4',
                    port: 1234,
                } as any);
            });

            it('should handle color temperature at minimum value (2000K)', done => {
                (service as any).devices['1.2.3.4'] = 'TestDevice';

                service.on('deviceStatusUpdate', data => {
                    expect(data.status.colorTemInKelvin).to.equal(2000);
                    done();
                });

                const msg = {
                    msg: {
                        cmd: 'devStatus',
                        data: {
                            onOff: 1,
                            brightness: 50,
                            color: { r: 255, g: 200, b: 100 },
                            colorTemInKelvin: 2000,
                        },
                    },
                };
                const buf = Buffer.from(JSON.stringify(msg));
                (service as any).onUdpMessage(buf, {
                    address: '1.2.3.4',
                    port: 1234,
                } as any);
            });

            it('should handle color temperature at maximum value (9000K)', done => {
                (service as any).devices['1.2.3.4'] = 'TestDevice';

                service.on('deviceStatusUpdate', data => {
                    expect(data.status.colorTemInKelvin).to.equal(9000);
                    done();
                });

                const msg = {
                    msg: {
                        cmd: 'devStatus',
                        data: {
                            onOff: 1,
                            brightness: 50,
                            color: { r: 100, g: 150, b: 200 },
                            colorTemInKelvin: 9000,
                        },
                    },
                };
                const buf = Buffer.from(JSON.stringify(msg));
                (service as any).onUdpMessage(buf, {
                    address: '1.2.3.4',
                    port: 1234,
                } as any);
            });
        });

        it('should handle completely empty device status data', () => {
            (service as any).devices['1.2.3.4'] = 'TestDevice';

            const msg = {
                msg: {
                    cmd: 'devStatus',
                    data: {},
                },
            };
            const buf = Buffer.from(JSON.stringify(msg));

            // Should not throw
            expect(() => {
                (service as any).onUdpMessage(buf, { address: '1.2.3.4', port: 1234 });
            }).to.not.throw();
        });

        it('should handle null color object in device status', done => {
            (service as any).devices['1.2.3.4'] = 'TestDevice';

            service.on('deviceStatusUpdate', data => {
                // Should have default color
                expect(data.status.color).to.match(/^#[0-9A-F]{6}$/);
                done();
            });

            const msg = {
                msg: {
                    cmd: 'devStatus',
                    data: {
                        onOff: 1,
                        brightness: 50,
                        color: null,
                        colorTemInKelvin: 3000,
                    },
                },
            };
            const buf = Buffer.from(JSON.stringify(msg));
            (service as any).onUdpMessage(buf, {
                address: '1.2.3.4',
                port: 1234,
            } as any);
        });

        it('should handle color values with RGB at boundaries', done => {
            (service as any).devices['1.2.3.4'] = 'TestDevice';

            service.on('deviceStatusUpdate', data => {
                expect(data.status.color).to.equal('#FFFFFF');
                done();
            });

            const msg = {
                msg: {
                    cmd: 'devStatus',
                    data: {
                        onOff: 1,
                        brightness: 100,
                        color: { r: 255, g: 255, b: 255 },
                        colorTemInKelvin: 3000,
                    },
                },
            };
            const buf = Buffer.from(JSON.stringify(msg));
            (service as any).onUdpMessage(buf, {
                address: '1.2.3.4',
                port: 1234,
            } as any);
        });
    });

    describe('Scan Messages with Edge Cases', () => {
        it('should handle scan message with special characters in device name', done => {
            service.on('deviceDiscovered', data => {
                expect(data.deviceName).to.include('TestDevice');
                done();
            });

            const msg = {
                msg: {
                    cmd: 'scan',
                    data: { device: 'TestDevice_特殊文字_!@#$%', foo: 'bar' },
                },
            };
            const buf = Buffer.from(JSON.stringify(msg));
            (service as any).onUdpMessage(buf, {
                address: '1.2.3.4',
                port: 1234,
            } as any);
        });

        it('should handle scan message with very long device name', done => {
            const longName = 'A'.repeat(100);
            service.on('deviceDiscovered', data => {
                expect(data.deviceName).to.have.length.greaterThan(50);
                done();
            });

            const msg = {
                msg: {
                    cmd: 'scan',
                    data: { device: longName, foo: 'bar' },
                },
            };
            const buf = Buffer.from(JSON.stringify(msg));
            (service as any).onUdpMessage(buf, {
                address: '1.2.3.4',
                port: 1234,
            } as any);
        });

        it('should handle scan message with empty device name', () => {
            let eventEmitted = false;
            service.on('deviceDiscovered', () => {
                eventEmitted = true;
            });

            const msg = {
                msg: {
                    cmd: 'scan',
                    data: { device: '', foo: 'bar' },
                },
            };
            const buf = Buffer.from(JSON.stringify(msg));
            (service as any).onUdpMessage(buf, {
                address: '1.2.3.4',
                port: 1234,
            } as any);

            // Empty device name should not trigger discovery event
            expect(eventEmitted).to.be.false;
        });
    });
});
