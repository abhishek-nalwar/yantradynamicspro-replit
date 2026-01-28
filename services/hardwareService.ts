
import { Command, BoardType, Block, BlockType } from '../types';

export interface PairedDevice {
  id: string;
  name: string;
  lastConnected: number;
}

class HardwareService {
  private device: any = null;
  private characteristic: any = null; 
  private port: any = null; 
  private writer: any = null; 
  private currentBoard: BoardType = BoardType.ESP32;
  private STORAGE_KEY = 'robo_paired_devices';
  private LAST_DEVICE_KEY = 'robo_last_device';
  private onDisconnectCallback: (() => void) | null = null;
  private onReconnectCallback: ((name: string) => void) | null = null;
  private autoReconnectEnabled: boolean = false;
  private reconnectAttempts: number = 0;
  private maxReconnectAttempts: number = 999;
  private reconnectDelay: number = 4000;

  setOnDisconnect(callback: () => void): void {
    this.onDisconnectCallback = callback;
  }

  setOnReconnect(callback: (name: string) => void): void {
    this.onReconnectCallback = callback;
  }

  enableAutoReconnect(): void {
    this.autoReconnectEnabled = true;
    this.reconnectAttempts = 0;
  }

  disableAutoReconnect(): void {
    this.autoReconnectEnabled = false;
    this.reconnectAttempts = 0;
  }

  private saveLastDevice(device: any): void {
    if (device?.id) {
      localStorage.setItem(this.LAST_DEVICE_KEY, JSON.stringify({
        id: device.id,
        name: device.name || 'ESP32 Arm'
      }));
    }
  }

  private getLastDevice(): { id: string; name: string } | null {
    try {
      const data = localStorage.getItem(this.LAST_DEVICE_KEY);
      return data ? JSON.parse(data) : null;
    } catch {
      return null;
    }
  }

  private handleDisconnect = (): void => {
    console.log('BLE device disconnected');
    const lastDevice = this.getLastDevice();
    const disconnectedDevice = this.device;
    this.device = null;
    this.characteristic = null;
    
    if (this.onDisconnectCallback) {
      this.onDisconnectCallback();
    }

    if (this.autoReconnectEnabled && lastDevice && this.reconnectAttempts < this.maxReconnectAttempts) {
      console.log(`Auto-reconnect enabled. Will attempt reconnection in ${this.reconnectDelay}ms...`);
      this.reconnectAttempts++;
      setTimeout(() => this.attemptAutoReconnect(lastDevice, disconnectedDevice), this.reconnectDelay);
    }
  };

  private async attemptAutoReconnect(lastDevice: { id: string; name: string }, originalDevice?: any): Promise<void> {
    if (!this.autoReconnectEnabled) return;
    
    console.log(`Auto-reconnect attempt ${this.reconnectAttempts}/${this.maxReconnectAttempts} for ${lastDevice.name}...`);
    
    // Helper to add timeout to promises
    const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> => {
      return Promise.race([
        promise,
        new Promise<T>((_, reject) => setTimeout(() => reject(new Error('Timeout')), ms))
      ]);
    };
    
    try {
      // Try to reconnect using the original device reference first (only for first 3 attempts)
      if (originalDevice && originalDevice.gatt && this.reconnectAttempts <= 3) {
        try {
          console.log('Trying direct GATT reconnect...');
          const server: any = await withTimeout(originalDevice.gatt.connect(), 5000);
          
          let service = null;
          for (const uuid of this.BLE_SERVICE_UUIDS) {
            try {
              service = await server?.getPrimaryService(uuid);
              if (service) break;
            } catch (e) { continue; }
          }
          
          if (service) {
            for (const uuid of this.BLE_CHARACTERISTIC_UUIDS) {
              try {
                this.characteristic = await service.getCharacteristic(uuid);
                if (this.characteristic) break;
              } catch (e) { continue; }
            }
            
            if (this.characteristic) {
              this.device = originalDevice;
              this.savePairedDevice(originalDevice);
              this.saveLastDevice(originalDevice);
              this.reconnectAttempts = 0;
              console.log(`Auto-reconnected to ${lastDevice.name} via direct GATT`);
              if (this.onReconnectCallback) {
                this.onReconnectCallback(lastDevice.name);
              }
              return;
            }
          }
        } catch (e) {
          console.log('Direct GATT reconnect failed, trying getDevices...');
        }
      }
      
      // Fallback to getDevices API (no user gesture required)
      const bluetooth = (navigator as any).bluetooth;
      if (bluetooth.getDevices) {
        const devices = await bluetooth.getDevices();
        console.log(`getDevices returned ${devices.length} devices`);
        
        const targetDevice = devices.find((d: any) => d.id === lastDevice.id || d.name === lastDevice.name);
        
        if (targetDevice) {
          console.log(`Found target device: ${targetDevice.name}, gatt connected: ${targetDevice.gatt?.connected}`);
          
          // Try watchAdvertisements to detect when device is available
          if (targetDevice.watchAdvertisements && !targetDevice.watchingAdvertisements) {
            try {
              await targetDevice.watchAdvertisements();
              console.log('Started watching advertisements for device');
            } catch (e) {
              console.log('watchAdvertisements not available or failed');
            }
          }
          
          targetDevice.addEventListener('gattserverdisconnected', this.handleDisconnect);
          console.log('Calling gatt.connect()...');
          const server: any = await withTimeout(targetDevice.gatt?.connect(), 5000);
          console.log('gatt.connect() succeeded');
          
          let service = null;
          for (const uuid of this.BLE_SERVICE_UUIDS) {
            try {
              service = await server?.getPrimaryService(uuid);
              if (service) break;
            } catch (e) { continue; }
          }
          
          if (service) {
            for (const uuid of this.BLE_CHARACTERISTIC_UUIDS) {
              try {
                this.characteristic = await service.getCharacteristic(uuid);
                if (this.characteristic) break;
              } catch (e) { continue; }
            }
            
            if (this.characteristic) {
              this.device = targetDevice;
              this.savePairedDevice(targetDevice);
              this.saveLastDevice(targetDevice);
              this.reconnectAttempts = 0;
              console.log(`Auto-reconnected to ${lastDevice.name} via getDevices`);
              if (this.onReconnectCallback) {
                this.onReconnectCallback(lastDevice.name);
              }
              return;
            }
          }
        }
      }
      
      // If we get here, reconnect failed - throw to trigger retry
      throw new Error('Device not found or connection failed');
    } catch (e) {
      console.log(`Auto-reconnect attempt failed: ${e}`);
      if (this.reconnectAttempts < this.maxReconnectAttempts) {
        this.reconnectAttempts++;
        console.log(`Retrying in ${this.reconnectDelay}ms... (${this.reconnectAttempts}/${this.maxReconnectAttempts})`);
        setTimeout(() => this.attemptAutoReconnect(lastDevice, originalDevice), this.reconnectDelay);
      } else {
        console.log('Max reconnect attempts reached. Please reconnect manually.');
        this.autoReconnectEnabled = false;
      }
    }
  }

  private BLE_SERVICE_UUIDS = [
    '4fafc201-1fb5-459e-8fcc-c5c9c331914b',
    '6e400001-b5a3-f393-e0a9-e50e24dcca9e'
  ];
  
  private BLE_CHARACTERISTIC_UUIDS = [
    'beb5483e-36e1-4688-b7f5-ea07361b26a8',
    '6e400002-b5a3-f393-e0a9-e50e24dcca9e'
  ];

  isBluetoothSupported(): boolean {
    return typeof navigator !== 'undefined' && !!(navigator as any).bluetooth;
  }

  isSerialSupported(): boolean {
    return typeof navigator !== 'undefined' && !!(navigator as any).serial;
  }

  private savePairedDevice(device: any): void {
    const devices = this.getSavedPairedDevices();
    const existing = devices.findIndex(d => d.id === device.id);
    const newDevice: PairedDevice = {
      id: device.id,
      name: device.name || 'Unknown Device',
      lastConnected: Date.now()
    };
    if (existing >= 0) {
      devices[existing] = newDevice;
    } else {
      devices.push(newDevice);
    }
    localStorage.setItem(this.STORAGE_KEY, JSON.stringify(devices));
  }

  getSavedPairedDevices(): PairedDevice[] {
    try {
      return JSON.parse(localStorage.getItem(this.STORAGE_KEY) || '[]');
    } catch {
      return [];
    }
  }

  removePairedDevice(deviceId: string): void {
    const devices = this.getSavedPairedDevices().filter(d => d.id !== deviceId);
    localStorage.setItem(this.STORAGE_KEY, JSON.stringify(devices));
  }

  async getPairedDevices(): Promise<PairedDevice[]> {
    if (!this.isBluetoothSupported()) return [];
    
    try {
      const bluetooth = (navigator as any).bluetooth;
      if (bluetooth.getDevices) {
        const devices = await bluetooth.getDevices();
        const pairedDevices: PairedDevice[] = devices.map((d: any) => ({
          id: d.id,
          name: d.name || 'Unknown Device',
          lastConnected: Date.now()
        }));
        return pairedDevices;
      }
    } catch (e) {
      console.log('getDevices not supported, using localStorage');
    }
    
    return this.getSavedPairedDevices();
  }

  async connectToPairedDevice(deviceId: string, deviceName?: string): Promise<string> {
    if (!this.isBluetoothSupported()) {
      throw new Error("Web Bluetooth not supported.");
    }

    try {
      const bluetooth = (navigator as any).bluetooth;
      
      // Try using getDevices() first (Chrome 85+ with flag enabled)
      if (bluetooth.getDevices) {
        try {
          const devices = await bluetooth.getDevices();
          this.device = devices.find((d: any) => d.id === deviceId);
          
          if (this.device) {
            this.device.addEventListener('gattserverdisconnected', this.handleDisconnect);
            const server = await this.device.gatt?.connect();
            let service = null;
            for (const uuid of this.BLE_SERVICE_UUIDS) {
              try {
                service = await server?.getPrimaryService(uuid);
                if (service) break;
              } catch (e) { continue; }
            }

            if (service) {
              for (const uuid of this.BLE_CHARACTERISTIC_UUIDS) {
                try {
                  this.characteristic = await service.getCharacteristic(uuid);
                  if (this.characteristic) break;
                } catch (e) { continue; }
              }

              if (this.characteristic) {
                this.savePairedDevice(this.device);
                this.saveLastDevice(this.device);
                return this.device.name || 'ESP32 Arm';
              }
            }
          }
        } catch (e) {
          console.log('getDevices failed, falling back to requestDevice');
        }
      }
      
      // Fallback: Use requestDevice with a filter for the device name
      // This shows the browser picker but filtered to the specific device
      const savedDevices = this.getSavedPairedDevices();
      const savedDevice = savedDevices.find(d => d.id === deviceId);
      const nameToFind = deviceName || savedDevice?.name;
      
      if (nameToFind && nameToFind !== 'Unknown Device') {
        const options: any = {
          filters: [{ name: nameToFind }],
          optionalServices: this.BLE_SERVICE_UUIDS
        };
        
        this.device = await bluetooth.requestDevice(options);
        
        const server = await this.device.gatt?.connect();
        let service = null;
        for (const uuid of this.BLE_SERVICE_UUIDS) {
          try {
            service = await server?.getPrimaryService(uuid);
            if (service) break;
          } catch (e) { continue; }
        }

        if (!service) throw new Error("Compatible service not found.");

        for (const uuid of this.BLE_CHARACTERISTIC_UUIDS) {
          try {
            this.characteristic = await service.getCharacteristic(uuid);
            if (this.characteristic) break;
          } catch (e) { continue; }
        }

        if (!this.characteristic) throw new Error("Writable characteristic not found.");
        
        this.savePairedDevice(this.device);
        this.saveLastDevice(this.device);
        return this.device.name || 'ESP32 Arm';
      } else {
        throw new Error("Device name unknown. Please use 'Scan All Devices' to pair again.");
      }
    } catch (error: any) {
      throw error;
    }
  }

  async connect(boardType: BoardType, unfiltered: boolean = false): Promise<string> {
    this.currentBoard = boardType;
    if (boardType === BoardType.UNO) {
      return this.connectSerial();
    } else {
      return this.connectBluetooth(unfiltered);
    }
  }

  private async connectSerial(): Promise<string> {
    if (!this.isSerialSupported()) {
      throw new Error("Web Serial not supported in this browser.");
    }
    try {
      this.port = await (navigator as any).serial.requestPort();
      await this.port.open({ baudRate: 115200 });
      this.writer = this.port.writable.getWriter();
      return "Arduino Uno (USB)";
    } catch (e) {
      throw e;
    }
  }

  private async connectBluetooth(unfiltered: boolean = false): Promise<string> {
    if (!this.isBluetoothSupported()) {
      throw new Error("Web Bluetooth not supported.");
    }

    try {
      const options: any = unfiltered 
        ? { acceptAllDevices: true, optionalServices: this.BLE_SERVICE_UUIDS }
        : { 
            filters: [{ namePrefix: 'Acebott' }, { namePrefix: 'ESP32' }, { namePrefix: 'ROBO' }, { namePrefix: 'Servo' }],
            optionalServices: this.BLE_SERVICE_UUIDS 
          };

      this.device = await (navigator as any).bluetooth.requestDevice(options);
      this.device.addEventListener('gattserverdisconnected', this.handleDisconnect);

      const server = await this.device.gatt?.connect();
      let service = null;
      for (const uuid of this.BLE_SERVICE_UUIDS) {
        try {
          service = await server?.getPrimaryService(uuid);
          if (service) break;
        } catch (e) { continue; }
      }

      if (!service) throw new Error("Compatible service not found. Ensure the correct firmware is flashed.");

      for (const uuid of this.BLE_CHARACTERISTIC_UUIDS) {
        try {
          this.characteristic = await service.getCharacteristic(uuid);
          if (this.characteristic) break;
        } catch (e) { continue; }
      }

      if (!this.characteristic) throw new Error("Writable characteristic not found.");
      
      this.savePairedDevice(this.device);
      this.saveLastDevice(this.device);
      return this.device.name || 'ESP32 Arm';
    } catch (error: any) {
      throw error;
    }
  }

  async disconnect() {
    this.disableAutoReconnect();
    try {
      if (this.device?.gatt?.connected) this.device.gatt.disconnect();
      if (this.writer) await this.writer.close();
      if (this.port) await this.port.close();
    } catch (e) {
      console.error(e);
    } finally {
      this.device = null;
      this.characteristic = null;
      this.port = null;
      this.writer = null;
    }
  }

  async syncProgram(blocks: Block[]): Promise<void> {
    const expandedInstructions: any[] = [];
    let currentSpeed = 50;
    
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      
      switch (b.type) {
        case BlockType.MOVE:
          expandedInstructions.push({ t: 'm', j: b.value.joint[0], a: b.value.angle, s: currentSpeed });
          break;
        case BlockType.WAIT:
          expandedInstructions.push({ t: 'w', d: b.value * 1000 });
          break;
        case BlockType.GRIPPER:
          expandedInstructions.push({ t: 'g', v: b.value === 'open' ? 1 : 0 });
          break;
        case BlockType.SPEED:
          currentSpeed = b.value;
          expandedInstructions.push({ t: 's', p: b.value });
          break;
        case BlockType.REPEAT:
          const loopCount = b.value.times || 2;
          const blocksToRepeat = expandedInstructions.slice();
          for (let loop = 1; loop < loopCount; loop++) {
            expandedInstructions.push(...blocksToRepeat);
          }
          break;
        case BlockType.HOME:
          expandedInstructions.push({ t: 'h' });
          break;
      }
    }

    if (!this.isConnected()) {
      throw new Error('Not connected to device');
    }

    await this.sendCommand({ cmd: 'start_sync', count: expandedInstructions.length });
    await new Promise(resolve => setTimeout(resolve, 150));
    
    for (let i = 0; i < expandedInstructions.length; i++) {
      if (!this.isConnected()) {
        throw new Error('Connection lost during sync');
      }
      await this.sendCommand({ cmd: 'step', n: i + 1, ...expandedInstructions[i] });
      await new Promise(resolve => setTimeout(resolve, 80));
    }
    
    await new Promise(resolve => setTimeout(resolve, 100));
    
    // Enable auto-reconnect BEFORE run_sync since arm will execute and may disconnect
    this.enableAutoReconnect();
    const deviceBeforeSync = this.device;
    const lastDeviceInfo = this.getLastDevice();
    
    try {
      await this.sendCommand({ cmd: 'run_sync' });
    } catch (e) {
      // run_sync was likely sent - arm will execute even if connection drops
      console.log('run_sync sent, connection may drop during execution');
    }
    
    // Monitor connection after sync and trigger reconnect when disconnection is detected
    // The gattserverdisconnected event doesn't always fire on GATT errors
    let checkCount = 0;
    const maxChecks = 30; // Check for up to 2 minutes (30 checks * 4 seconds)
    
    const checkConnection = () => {
      checkCount++;
      
      if (!this.autoReconnectEnabled) {
        console.log('Auto-reconnect disabled, stopping connection monitor');
        return;
      }
      
      if (this.isConnected()) {
        // Still connected or already reconnected, keep monitoring
        if (checkCount < maxChecks) {
          setTimeout(checkConnection, this.reconnectDelay);
        }
        return;
      }
      
      // Disconnected - start reconnect attempts if not already running
      if (this.reconnectAttempts === 0) {
        console.log('Connection lost after sync, triggering reconnect...');
        this.reconnectAttempts = 1;
        this.attemptAutoReconnect(lastDeviceInfo, deviceBeforeSync);
      }
    };
    
    // Start monitoring after initial delay
    setTimeout(checkConnection, this.reconnectDelay);
  }

  async sendCommand(command: Command): Promise<void> {
    const encoder = new TextEncoder();
    const dataString = JSON.stringify(command) + '\n';
    const data = encoder.encode(dataString);

    try {
      if (this.currentBoard === BoardType.UNO && this.writer) {
        await this.writer.write(data);
      } else if (this.characteristic && this.device?.gatt?.connected) {
        await this.characteristic.writeValue(data);
      } else if (this.characteristic) {
        throw new Error('BLE connection lost');
      } else {
        console.info('Simulated Payload Sent:', dataString);
      }
    } catch (error: any) {
      console.error('Failed to send command:', error);
      if (error.message?.includes('GATT') || error.message?.includes('disconnected') || error.message?.includes('connection')) {
        this.device = null;
        this.characteristic = null;
      }
      throw error;
    }
  }

  resetConnection(): void {
    this.device = null;
    this.characteristic = null;
    this.port = null;
    this.writer = null;
  }

  isConnected(): boolean {
    return !!(this.device?.gatt?.connected || this.port);
  }
}

export const hardwareService = new HardwareService();
