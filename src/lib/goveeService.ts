/**
 * GoveeService handles all business logic for device discovery, status updates, and UDP communication.
 * This class is independent from ioBroker.Adapter and can be tested separately.
 */

import * as dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import type { GoveeServiceOptions } from './goveeServiceOptions';
import { miredToKelvin } from './tools/colorConversion';
import { componentToHex, hexToRgb } from './tools/hexTool';
import { isValidIpAddress } from './tools/ipValidation';

/**
 * Device discovery event data.
 */
export interface DeviceDiscoveryEvent {
    /** The IP address of the discovered device. */
    ip: string;
    /** The sanitized device name. */
    deviceName: string;
    /** The device model. */
    deviceModel: string;
}

/**
 * Device status update event data.
 */
export interface DeviceStatusEvent {
    /** The sanitized device name. */
    deviceName: string;
    /** The IP address of the device. */
    ip: string;
    /** The current status of the device. */
    status: {
        /** Current on/off state. */
        onOff: boolean;
        /** Current brightness level. */
        brightness: number;
        /** Current color as hex string. */
        color: string;
        /** Current color temperature in Kelvin. */
        colorTemInKelvin: number;
    };
}

/**
 * Device reachability change event data.
 */
export interface DeviceOnlineEvent {
    /** The sanitized device name. */
    deviceName: string;
    /** The IP address of the device. */
    ip: string;
    /** Whether the device currently answers status requests. */
    online: boolean;
}

/**
 * GoveeService handles all business logic for device discovery, status updates, and UDP communication.
 * This class is independent from ioBroker.Adapter and can be tested separately.
 *
 * Events:
 *   - 'deviceDiscovered': Emitted when a new device is found
 *   - 'deviceStatusUpdate': Emitted when device status is updated
 *   - 'deviceOnlineChange': Emitted when a device becomes reachable or stops answering
 *   - 'serviceStarted': Emitted once the UDP socket is bound and discovery is running
 *   - 'serviceError': Emitted on fatal startup errors (bind/multicast failed, the service never receives)
 *
 * Usage:
 *   const service = new GoveeService(options);
 *   service.on('deviceDiscovered', (data) => { ... });
 *   service.on('deviceStatusUpdate', (data) => { ... });
 *   service.start();
 *   // ...
 *   service.stop();
 */
export class GoveeService extends EventEmitter {
    private socket: dgram.Socket;
    private options: GoveeServiceOptions;
    private devices: { [ip: string]: string } = {};
    private loggedDevices: string[] = [];
    private lastStatusLog: { [ip: string]: string } = {};
    /** Status requests sent by the refresh interval that the device has not answered yet. */
    private unansweredRequests: { [ip: string]: number } = {};
    /** Last reported reachability per device; undefined until it is known. */
    private online: { [ip: string]: boolean } = {};
    private searchInterval?: unknown;
    private refreshInterval?: unknown;
    private scanMode: 'interval' | 'once' | 'never' = 'interval';
    private stopped = false;
    private started = false;

    /**
     * A device is reported offline once this many consecutive status requests went unanswered.
     * UDP may drop single packets, so one missed answer must not flip the state.
     */
    static readonly OFFLINE_AFTER_UNANSWERED_REQUESTS = 3;
    static readonly LOCAL_PORT = 4002;
    static readonly SEND_SCAN_PORT = 4001;
    static readonly CONTROL_PORT = 4003;
    static readonly M_CAST = '239.255.255.250';
    static readonly scanMessage = {
        msg: { cmd: 'scan', data: { account_topic: 'reserved' } },
    };
    static readonly requestStatusMessage = {
        msg: { cmd: 'devStatus', data: {} },
    };

    /**
     * Create a new GoveeService instance.
     *
     * @param options Configuration options for the service.
     */
    constructor(options: GoveeServiceOptions) {
        super();
        this.options = options;
        this.socket = dgram.createSocket({ type: 'udp4' });
        // Get scanMode from options, fallback to interval
        const providedScanMode = options.scanMode;

        if (providedScanMode === 'once' || providedScanMode === 'never') {
            this.scanMode = providedScanMode;
        } else {
            this.scanMode = 'interval';
        }
    }

    /**
     * Bind UDP socket and start device search/refresh intervals.
     */
    public start(): void {
        if (this.stopped) {
            // stop() was called before start(), e.g. the adapter unloaded during startup
            return;
        }
        this.socket.on('message', this.onUdpMessage.bind(this));
        this.socket.on('error', error => {
            this.options.logger?.error(`UDP socket error: ${error.message}`);
            // A socket 'error' before successful startup (bind phase) is fatal: the socket
            // is closed by Node and no messages will ever be received. After startup,
            // socket errors are transient async send failures (e.g. EHOSTUNREACH during a
            // network blip) that do NOT close the socket, so the service keeps working.
            if (!this.started) {
                this.emit('serviceError', error);
            }
        });
        this.socket.bind(
            { address: this.options.interface, port: GoveeService.LOCAL_PORT },
            this.serverBound.bind(this),
        );
    }

    private serverBound(): void {
        try {
            this.socket.setBroadcast(true);
            this.socket.setMulticastTTL(128);
            this.socket.setMulticastInterface(this.options.interface);
            this.socket.addMembership(GoveeService.M_CAST);
        } catch (err) {
            // e.g. interface disappeared between bind and multicast setup
            const error = err instanceof Error ? err : new Error(String(err));
            this.options.logger?.error(`Failed to set up multicast on ${this.options.interface}: ${error.message}`);
            this.emit('serviceError', error);
            this.stop();
            return;
        }

        // Add manual IP addresses if provided
        if (this.options.manualIpAddresses && this.options.manualIpAddresses.length > 0) {
            this.addManualDevices(this.options.manualIpAddresses);
        }

        // Start discovery according to scanMode
        this.options.logger?.debug(`Device discovery mode: "${this.scanMode}"`);

        const setIntervalFn = this.options.setInterval ?? setInterval;

        if (this.scanMode === 'interval') {
            this.searchInterval = setIntervalFn(() => this.sendScan(), this.options.searchInterval * 1000);
        } else if (this.scanMode === 'once') {
            this.sendScan();
        }

        this.refreshInterval = setIntervalFn(
            () => this.refreshAllDevices(),
            this.options.deviceStatusRefreshInterval * 1000,
        );

        // Emit serviceStarted event after successful startup
        this.started = true;
        this.emit('serviceStarted');
    }

    /**
     * Handle incoming UDP messages.
     *
     * @param message The message buffer.
     * @param remote The sender info.
     */
    private onUdpMessage(message: Buffer, remote: dgram.RemoteInfo): void {
        let messageObject: { msg: { cmd: string; data: any } };
        try {
            messageObject = JSON.parse(message.toString());
        } catch (err) {
            // Never throw here: an exception inside the dgram 'message' handler would
            // crash the whole process on a single bad packet from the network.
            this.options.logger?.error(
                `Malformed UDP message from ${remote.address}:${remote.port}: ${err instanceof Error ? err.message : String(err)}`,
            );
            return;
        }
        if (typeof messageObject?.msg?.cmd !== 'string') {
            this.options.logger?.debug(
                `Ignoring UDP message without msg.cmd from ${remote.address}:${remote.port} - ${message.toString()}`,
            );
            return;
        }
        switch (messageObject.msg.cmd) {
            case 'scan': {
                if (messageObject.msg.data.device) {
                    const deviceName = messageObject.msg.data.device.replace(
                        this.options.forbiddenChars ?? /[^a-zA-Z0-9_-]/g,
                        '_',
                    );
                    this.assignDevice(remote.address, deviceName);
                    if (this.options.extendedLogging && !this.loggedDevices.includes(remote.address.toString())) {
                        this.options.logger?.info(
                            `Discovered device: ${deviceName} at ${remote.address} (model: ${messageObject.msg.data.sku})`,
                        );
                        this.loggedDevices.push(remote.address.toString());
                    }
                    this.emit('deviceDiscovered', {
                        ip: remote.address,
                        deviceName: deviceName,
                        deviceModel: messageObject.msg.data.sku,
                    });
                    this.markDeviceSeen(remote.address);
                }
                break;
            }
            case 'devStatus': {
                const sendingDevice = this.devices[remote.address];
                if (sendingDevice) {
                    if (this.options.extendedLogging) {
                        const statusString = JSON.stringify(messageObject);
                        if (this.lastStatusLog[remote.address] !== statusString) {
                            this.options.logger?.info(`device status message data: ${statusString}`);
                            this.lastStatusLog[remote.address] = statusString;
                        }
                    }
                    this.markDeviceSeen(remote.address);
                    this.emitDeviceStatusUpdate(sendingDevice, remote.address, messageObject);
                }
                break;
            }
            default: {
                this.options.logger?.debug(`message from: ${remote.address}:${remote.port} - ${message.toString()}`);
            }
        }
    }

    /**
     * Send device status request to all known devices.
     */
    public refreshAllDevices(): void {
        for (const ip in this.devices) {
            const unanswered = this.unansweredRequests[ip] ?? 0;
            if (unanswered >= GoveeService.OFFLINE_AFTER_UNANSWERED_REQUESTS) {
                this.setDeviceOnline(ip, false);
            }
            this.unansweredRequests[ip] = unanswered + 1;
            this.requestDeviceStatus(ip);
        }
    }

    /**
     * Store which device answers at an IP address. Reachability is tracked per IP, so the
     * bookkeeping has to follow when a device moves to another IP or an IP gets another name.
     *
     * @param ip The IP address the device answered from.
     * @param deviceName The sanitized device name.
     */
    private assignDevice(ip: string, deviceName: string): void {
        // The device moved to this IP (e.g. a new DHCP lease): stop polling the old one, otherwise
        // its unanswered requests would report the device offline although it answers here
        for (const otherIp in this.devices) {
            if (otherIp !== ip && this.devices[otherIp] === deviceName) {
                this.forgetDevice(otherIp);
            }
        }

        // Another name answers at this IP (e.g. a manual entry the scan now identifies): the old
        // name no longer gets updates, so report it offline and start fresh for the new name
        const previousName = this.devices[ip];
        if (previousName !== undefined && previousName !== deviceName) {
            if (this.online[ip]) {
                this.emit('deviceOnlineChange', {
                    deviceName: previousName,
                    ip,
                    online: false,
                } satisfies DeviceOnlineEvent);
            }
            this.forgetDevice(ip);
        }

        this.devices[ip] = deviceName;
    }

    /**
     * Drop all state kept for an IP address.
     *
     * @param ip The IP address of the device.
     */
    private forgetDevice(ip: string): void {
        delete this.devices[ip];
        delete this.unansweredRequests[ip];
        delete this.online[ip];
        delete this.lastStatusLog[ip];
    }

    /**
     * Record that a device answered, which makes it reachable.
     *
     * @param ip The IP address of the device.
     */
    private markDeviceSeen(ip: string): void {
        this.unansweredRequests[ip] = 0;
        this.setDeviceOnline(ip, true);
    }

    /**
     * Store the reachability of a device and emit 'deviceOnlineChange' if it changed.
     *
     * @param ip The IP address of the device.
     * @param online Whether the device is reachable.
     */
    private setDeviceOnline(ip: string, online: boolean): void {
        const deviceName = this.devices[ip];
        if (!deviceName || this.online[ip] === online) {
            return;
        }
        this.online[ip] = online;
        this.options.logger?.debug(`Device ${deviceName} at ${ip} is ${online ? 'online' : 'offline'}`);
        this.emit('deviceOnlineChange', { deviceName, ip, online } satisfies DeviceOnlineEvent);
    }

    /**
     * Send device status request to a specific device.
     *
     * @param receiver The IP address or hostname of the device.
     */
    public requestDeviceStatus(receiver: string): void {
        const requestDeviceStatusBuffer = Buffer.from(JSON.stringify(GoveeService.requestStatusMessage));
        this.socket.send(
            requestDeviceStatusBuffer,
            0,
            requestDeviceStatusBuffer.length,
            GoveeService.CONTROL_PORT,
            receiver,
        );
    }

    /**
     * Send scan message to the UDP multicast address.
     */
    public sendScan(): void {
        if (this.options.extendedLogging) {
            this.options.logger?.debug('sending scan message');
        }
        const scanMessageBuffer = Buffer.from(JSON.stringify(GoveeService.scanMessage));
        this.socket.send(
            scanMessageBuffer,
            0,
            scanMessageBuffer.length,
            GoveeService.SEND_SCAN_PORT,
            GoveeService.M_CAST,
        );
    }

    /**
     * Add manual devices by IP address without discovery.
     * These devices will be added to the device list and can be controlled.
     *
     * @param ipAddresses Array of IP addresses to add as manual devices.
     */
    public addManualDevices(ipAddresses: string[]): void {
        for (const ip of ipAddresses) {
            if (!ip || ip.trim().length === 0) {
                continue;
            }
            const trimmedIp = ip.trim();

            // Validate IP address format
            if (!isValidIpAddress(trimmedIp)) {
                this.options.logger?.error(`Invalid IP address format: "${trimmedIp}" - skipping this entry`);
                continue;
            }

            // Generate a device name based on the IP address
            const deviceName = `Manual_${trimmedIp.replace(/\./g, '_')}`;
            this.devices[trimmedIp] = deviceName;
            this.options.logger?.info(`Added manual device: ${deviceName} at ${trimmedIp}`);

            // Emit discovery event for manual device
            this.emit('deviceDiscovered', {
                ip: trimmedIp,
                deviceName: deviceName,
            });

            // Request initial status
            this.requestDeviceStatus(trimmedIp);
        }
    }

    /**
     * Stop all intervals and close the socket. Safe to call multiple times and
     * also when the socket was never bound or already errored.
     */
    public stop(): void {
        if (this.stopped) {
            return;
        }
        this.stopped = true;
        this.options.logger?.debug('Stopping GoveeService and closing UDP socket.');
        const clearIntervalFn = this.options.clearInterval ?? (clearInterval as (t: unknown) => void);

        if (this.searchInterval) {
            clearIntervalFn(this.searchInterval);
            this.searchInterval = undefined;
        }
        if (this.refreshInterval) {
            clearIntervalFn(this.refreshInterval);
            this.refreshInterval = undefined;
        }
        try {
            this.socket.close();
        } catch {
            // socket already closed (e.g. after a bind error) - nothing to clean up
        }
    }

    /**
     * Get all known devices.
     */
    public getDevices(): { [ip: string]: string } {
        return this.devices;
    }

    /**
     * Handles a state change and sends the appropriate command to the device.
     *
     * @param id The state ID
     * @param state The new state object
     * @param receiver The device IP as string
     */
    public handleStateChange(id: string, state: ioBroker.State, receiver: string): void {
        const stateKey = id.split('.')[4];
        switch (stateKey) {
            case 'onOff':
                this.sendTurnCommand(receiver, !!state.val);
                break;
            case 'brightness':
                this.sendBrightnessCommand(receiver, Number(state.val));
                break;
            case 'colorTemInKelvin':
                this.sendColorTempCommand(receiver, Number(state.val));
                break;
            case 'colorTemperature': {
                const mired = Number(state.val);
                if (Number.isFinite(mired) && mired > 0) {
                    this.sendColorTempCommand(receiver, miredToKelvin(mired));
                }
                break;
            }
            case 'color': {
                const colorValue = state.val?.toString();
                if (colorValue) {
                    this.sendColorCommand(receiver, colorValue);
                }
                break;
            }
        }
    }
    /**
     * Send a turn on/off command to a device.
     *
     * @param receiver IP address or hostname
     * @param value true for on, false for off
     */
    public sendTurnCommand(receiver: string, value: boolean): void {
        const turnMessage = {
            msg: { cmd: 'turn', data: { value: value ? 1 : 0 } },
        };
        const turnMessageBuffer = Buffer.from(JSON.stringify(turnMessage));
        this.socket.send(turnMessageBuffer, 0, turnMessageBuffer.length, GoveeService.CONTROL_PORT, receiver);
    }

    /**
     * Send a brightness command to a device.
     *
     * @param receiver IP address or hostname
     * @param value Brightness value
     */
    public sendBrightnessCommand(receiver: string, value: number): void {
        const brightnessMessage = { msg: { cmd: 'brightness', data: { value } } };
        const brightnessMessageBuffer = Buffer.from(JSON.stringify(brightnessMessage));
        this.socket.send(
            brightnessMessageBuffer,
            0,
            brightnessMessageBuffer.length,
            GoveeService.CONTROL_PORT,
            receiver,
        );
    }

    /**
     * Send a color temperature command to a device.
     *
     * @param receiver IP address or hostname
     * @param kelvin Color temperature in Kelvin
     */
    public sendColorTempCommand(receiver: string, kelvin: number): void {
        const colorTempMessageBuffer = Buffer.from(
            JSON.stringify({
                msg: {
                    cmd: 'colorwc',
                    data: { color: { r: 0, g: 0, b: 0 }, colorTemInKelvin: kelvin },
                },
            }),
        );
        this.socket.send(colorTempMessageBuffer, 0, colorTempMessageBuffer.length, GoveeService.CONTROL_PORT, receiver);
    }

    /**
     * Send a color command to a device.
     *
     * @param receiver IP address or hostname
     * @param hexColor Color as hex string (e.g. #FFAABB)
     */
    public sendColorCommand(receiver: string, hexColor: string): void {
        const rgb = hexToRgb(hexColor);
        const colorMessage = { msg: { cmd: 'colorwc', data: { color: rgb } } };
        const colorMessageBuffer = Buffer.from(JSON.stringify(colorMessage));
        this.socket.send(colorMessageBuffer, 0, colorMessageBuffer.length, GoveeService.CONTROL_PORT, receiver);
    }

    /**
     * Emit device status update event with parsed status data.
     *
     * @param deviceName The device name.
     * @param ip The device IP address.
     * @param messageObject The parsed message object containing device status.
     */
    private emitDeviceStatusUpdate(deviceName: string, ip: string, messageObject: any): void {
        const deviceData = messageObject.msg.data;
        // Robust: Fallback for missing or invalid color data
        let colorString = '#000000';
        if (deviceData.color && typeof deviceData.color === 'object') {
            const r = typeof deviceData.color.r === 'number' ? deviceData.color.r : 0;
            const g = typeof deviceData.color.g === 'number' ? deviceData.color.g : 0;
            const b = typeof deviceData.color.b === 'number' ? deviceData.color.b : 0;
            colorString = `#${componentToHex(r)}${componentToHex(g)}${componentToHex(b)}`;
        }
        this.emit('deviceStatusUpdate', {
            deviceName: deviceName,
            ip: ip,
            status: {
                onOff: deviceData.onOff === 1,
                brightness: deviceData.brightness,
                color: colorString,
                colorTemInKelvin: deviceData.colorTemInKelvin,
            },
        });
    }
}
