// Copyright (c) 2019-2021 Zero Density Inc.
//
// This file is part of realityhub-api.
//
// realityhub-api is free software: you can redistribute it and/or modify
// it under the terms of the GNU General Public License version 2, as published by 
// the Free Software Foundation.
//
// realityhub-api is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU General Public License for more details.
//
// You should have received a copy of the GNU General Public License
// along with realityhub-api. If not, see <https://www.gnu.org/licenses/>.

const { v4: uuid } = require('uuid');
const BrokerBase = require('./BrokerBase.js');
const BrokerError = require('./BrokerError.js');
const RawRequest = require('./RawRequest.js');
const consoleLogger = require('./consoleLogger.js');
const onceMultiple = require('./onceMultiple.js');
const BinaryTransport = require('./BinaryTransport.js');

const SOCKET_DETACHED = Symbol('socketDetached');

let ws;

const runningInBrowser = typeof window !== 'undefined';

if (runningInBrowser) {
  ws = WebSocket;
} else {
  ws = require('ws');
}

// Parsed JSON containers are private to each logical client. Strings (including
// large encoded payloads) can be reused without reparsing or copying their bytes.
function cloneMessageValue(value) {
  if (value === null || typeof value !== 'object') return value;

  const clone = Array.isArray(value) ? [] : {};
  const pending = [{ source: value, target: clone }];

  while (pending.length) {
    const { source, target } = pending.pop();

    for (const key of Object.keys(source)) {
      const child = source[key];
      let copy = child;

      if (child !== null && typeof child === 'object') {
        copy = Array.isArray(child) ? [] : {};
        pending.push({ source: child, target: copy });
      }

      // Define own properties so a JSON "__proto__" key stays ordinary data.
      Object.defineProperty(target, key, {
        value: copy,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }

  return clone;
}

module.exports = class BrokerClient extends BrokerBase {
  /**
   * BrokerClient constructor
   * @param {object} params Parameters
   * @param {string} params.webSocketURL WebSocket URL
   * @param {boolean} [params.ssl] Use secure WebSockets.
   * @param {import('tls').SecureContextOptions['ca']} [params.ca] Trusted PEM certificates for Node.js WSS.
   *   Supplying a CA enables certificate and hostname verification. Omitting it preserves legacy
   *   connections to unverified servers. Browsers manage their own trust.
   * @param {string} [params.moduleName] Module name
   * @param {number} [params.maxPacketSize] Maximum websocket packet size
   * @param {Logger} [params.logger] Logger instance
   * @param {boolean} [params.isDuplicate] [Private property, used internally]
   * @param {boolean} [params.parent] [Private property, used internally]
   */
  constructor(params = {}) {
    super(params);

    this.setMaxListeners(20);

    for (const func of [
      this.onOpen,
      this.onClose,
      this.onError,
      this.connect,
      this.onSocketMessage,
    ]) {
      const name = func.name;
      this[name] = func.bind(this);
    }

    this.logger = params.logger || consoleLogger(this.moduleName, { silent: true });

    this.isDuplicate = params.isDuplicate;
    this.parent = params.parent;
    this.ssl = params.ssl;
    this.ca = params.ca;
    this.duplicates = new Set();

    // moduleName of the server (will be set when we receive a ping message)
    this.serverModuleName = null;

    /**
     * A set of module names
     * Each time registerHandlersToRemote is called, the `remote` is added to this set.
     * BrokerClient uses the list of the remote endpoints for re-registering after a
     * reconnect.
     * @type {Set<string>}
     */
    this.registrars = new Set();

    this.webSocketURL = params.webSocketURL;
    this.connected = false;
    if (!this.isDuplicate) {
      this.binaryReceiver = new BinaryTransport.BinaryEventReceiver({
        deliver: (message, payload) => this.handleParsedMessage(message, payload),
        isSubscribed: eventName => this.hasEventSubscribers(eventName),
        onProgress: (header, receivedBytes) => {
          for (const client of [this, ...this.duplicates]) {
            if (client.events.get(header.eventName)?.length && client.listenerCount('binaryeventprogress')) {
              try {
                client.emit('binaryeventprogress', {
                  eventName: header.eventName, transferId: header.id, metadata: cloneMessageValue(header.metadata),
                  receivedBytes, totalBytes: header.totalBytes,
                });
              } catch (error) {
                this.logger.warn(error.message);
              }
            }
          }
        },
        onError: (header, error) => {
          this.logger.warn(error.message);
          for (const client of [this, ...this.duplicates]) {
            if (client.events.get(header.eventName)?.length) {
              client.emit('binaryeventerror', { eventName: header.eventName, error });
            }
          }
        },
      });
    }

    if (this.isDuplicate) {
      this.connected = this.isConnected();
    }
  }

  /**
   * Returns a `Promise` that will resolve once a `connect` event is emitted.
   * If BrokerClient is already connected then it will resolve in the next
   * event loop.
   * @returns {Promise}
   */
  getConnectPromise() {
    return new Promise((resolve) => {
      const looper = setInterval(() => {
        if (this.connected) {
          clearInterval(looper);
          resolve();
        }
      }, 0);
    });
  }

  forceReconnect() {
    this.removeSocketListeners();
    this.socket = null;
    this.connect(this.connectOptions);
  }

  /**
   * Connect to server.
   * @param {object} options Options
   * @param {string} options.host Hostname or IP of the target server.
   * @param {number} options.port WebSocket port of the target server.
   */
  connect(options) {
    if (this.isDuplicate) return;

    this.connectOptions = options;
    let url;

    if (!options) {
      url = new URL(location.href);
    } else {
      url = { hostname: options.host, port: options.port };
    }

    const scheme = (url.protocol === 'https:' || this.ssl) ? 'wss' : 'ws';

    const webSocketURL = url.port
      ? `${scheme}://${url.hostname}:${url.port}${this.webSocketURL}`
      : `${scheme}://${url.hostname}${this.webSocketURL}`;

    this.logger.info(`BrokerClient is connecting to ${webSocketURL}`);

    if (typeof process !== "undefined" && process.versions != null && process.versions.node != null) {
      // Scope legacy self-signed support to this socket.
      const tlsOptions = this.ca === undefined
        ? { rejectUnauthorized: false }
        : { ca: this.ca, rejectUnauthorized: true };
      this.socket = new ws(`${webSocketURL}?module=true`, scheme === 'wss' ? tlsOptions : undefined);
    } else {
      this.socket = new ws(webSocketURL);
    }
    
    this.socket.binaryType = 'arraybuffer';
    this.addSocketListeners();
  }

  /**
   * Duplicates a BrokerClient in order to share the same WebSocket.
   * @param {object} params Parameters
   * @param {string} params.moduleName Module name of the duplicate BrokerClient (a duplicate 
   * can have a different name than its parent)
   * @returns {BrokerClient}
   */
  duplicate(params) {
    const { moduleName } = params;
    let duplicates;
    let duplicate;

    if (this.isDuplicate) {
      duplicates = this.parent.duplicates;
      duplicate = new BrokerClient({
        parent: this.parent,
        isDuplicate: true,
        webSocketURL: this.webSocketURL,
        logger: this.logger,
        moduleName,
      });
    } else {
      duplicates = this.duplicates;
      duplicate = new BrokerClient({
        parent: this,
        isDuplicate: true,
        webSocketURL: this.webSocketURL,
        logger: this.logger,
        moduleName,
      });
    }

    duplicate.on('destroy', () => duplicates.delete(duplicate));
    duplicates.add(duplicate);

    duplicate
      .ping()
      .catch((ex) => {
        console.error(`Failed to send ping`);
        console.trace(ex.message);
      });

    return duplicate;
  }

  /**
   * Returns `true` if WebSocket connection is established.
   * @returns {boolean}
   */
  isConnected() {
    if (this.isDuplicate) {
      return this.parent.isConnected();
    }

    return this.connected;
  }

  /**
   * Sends a ping message to server.
   * @private
   */
  ping() {
    return this.sendMessage({ type: 'ping' });
  }

  /**
   * Returns the WebSocket instance.
   * @private
   */
  getSocket() {
    return this.socket;
  }

  async onSocketMessage(event) {
    try {
      await this.handleMessage(event.data);
    } catch (ex) {
      console.trace(ex);
    }
  }

  /**
   * Handles incoming messages.
   * @param {string} rawMessage Raw message
   * @async
   * @private
   */
  async handleMessage(rawMessage) {
    try {
      if (typeof rawMessage === 'string') {
        const message = JSON.parse(rawMessage);
        if (message.type === 'event') await this.binaryReceiver.enqueueEvent(message);
        else await this.handleParsedMessage(message);
      } else {
        const { header, payload } = BinaryTransport.parseBinaryFrame(rawMessage);
        this.binaryReceiver.receive(header, payload);
      }
    } catch (ex) {
      console.trace(ex);
    }
  }

  /**
   * Dispatches an already parsed message without exposing it to event handlers.
   * @param {object} message Parsed message
   * @async
   * @private
   */
  async handleParsedMessage(message, binaryPayload) {
    try {
      const socket = this.isDuplicate ? this.parent.getSocket() : this.socket;

      switch (message.type) {
        case 'response': {
          const eventName = `response::${message.requestId}`;
          if (this.listenerCount(eventName)) {
            this.emit(eventName, cloneMessageValue(message));
          }

          // Send the response to other duplicates (if we are parent)
          if (!this.isDuplicate) {
            for (const duplicate of this.duplicates) {
              duplicate.handleParsedMessage(message);
            }
          }

          break;
        }

        case 'event': {
          // Run previously registered event handlers
          for (const [subscribedEvent, entries] of this.events.entries()) {
            if (subscribedEvent === message.eventName && entries.length) {
              // Binary event payloads are read-only byte views shared by subscribers.
              const data = binaryPayload === undefined ? cloneMessageValue(message.data) : [binaryPayload];
              for (const entry of entries) {
                try {
                  entry.eventHandler(...data);
                } catch (ex) {
                  this.logger.warn(ex);
                } finally {
                  if (entry.once) {
                    this.unsubscribeFromAPIEvent(subscribedEvent, entry.eventHandler);
                  }
                }
              }
            }
          }

          // Send the event to other duplicates (if we are parent)
          if (!this.isDuplicate) {
            for (const duplicate of this.duplicates) {
              duplicate.handleParsedMessage(message, binaryPayload);
            }
          }

          break;
        }

        case 'subscribe': {
          const [vendor, moduleName, ...rest] = message.eventName.split('.');
          const eventName = rest.join('.');
          const targetModuleName = [vendor, moduleName].join('.');

          if (this.moduleName === targetModuleName) {
            this.emit('subscribe', { eventName });
            await this.sendResponse(socket, message, true);
          } else {
            // Check if the target is one of the duplicates (if we are parent)
            if (!this.isDuplicate) {
              for (const duplicate of this.duplicates) {
                if (duplicate.moduleName === targetModuleName) {
                  duplicate.handleParsedMessage(message);
                  return;
                }
              }
            }

            await this.sendResponse(
              socket,
              message,
              false,
              [{ error: `${message.eventName} sent to ${this.moduleName}. This is probably a mistake.` }],
            );
          }

          break;
        }

        case 'unsubscribe': {
          const [vendor, moduleName, ...rest] = message.eventName.split(".");
          const eventName = rest.join(".");
          const targetModuleName = [vendor, moduleName].join(".");

          if (this.moduleName === targetModuleName) {
            this.emit('unsubscribe', { eventName });
            await this.sendResponse(socket, message, true);
          } else {
            // Check if the target is one of the duplicates (if we are parent)
            if (!this.isDuplicate) {
              for (const duplicate of this.duplicates) {
                if (duplicate.moduleName === targetModuleName) {
                  duplicate.handleParsedMessage(message);
                  return;
                }
              }
            }

            await this.sendResponse(
              socket,
              message,
              false,
              [{ error: `${message.eventName} sent to ${this.moduleName}. This is probably a mistake.` }],
            );
          }

          break;
        }

        case 'ping': {
          this.serverModuleName = message.moduleName;

          if (!this.isDuplicate && message.targetModuleName !== this.moduleName) {
            for (const duplicate of this.duplicates) {
              if (duplicate.moduleName === message.targetModuleName) {
                duplicate.handleParsedMessage(message);
                return;
              }
            }
          }

          await Promise.all([
            this.sendResponse(socket, message, true),
            this.resubscribeModuleEvents(),
            this.subscribeToAPIEvent(`${message.moduleName}.moduleconnect`, ({ moduleName }) => {
              this.emit('moduleconnect', { moduleName });
              this.resubscribeModuleEvents();
            }),
            this.subscribeToAPIEvent(`${message.moduleName}.moduledisconnect`, ({ moduleName }) => {
              this.emit('moduledisconnect', { moduleName });
            }),
          ]);

          break;
        }

        default: {
          if (!this.apiHandlers.has(message.type)) {
            await this.sendResponse(
              socket,
              message,
              false,
              [{ error: `There is no handler registered for this type of message: ${message.type}` }],
            );
            return;
          }

          const { messageHandler, relay } = this.apiHandlers.get(message.type);

          try {
            let responseMessage = await messageHandler(...message.data);

            if (responseMessage instanceof RawRequest) {
              const rawRequest = responseMessage;
              rawRequest.setAncillaryData({
                ...message.ancillaryData,
                caller: {
                  moduleName: message.moduleName,
                },
              });
              responseMessage = await rawRequest.call(...message.data);
            }

            await this.sendResponse(socket, message, true, responseMessage, relay);
          } catch (ex) {
            if (ex instanceof BrokerError) {
              this.logger.error(ex.message);
              await this.sendResponse(socket, message, false, [{ error: ex.message }], relay);
              return;
            }

            this.logger.trace(ex);
            await this.sendResponse(socket, message, false, [{ error: 'ERROR' }], relay);
          }

          break;
        }
      }
    } catch (ex) {
      if (ex.code === 'TIMEOUT') {
        console.warn('Message timed out.');
        console.log(message);
        return;
      }

      console.trace(ex);
    }
  }

  hasEventSubscribers(eventName) {
    if (this.events.get(eventName)?.length) return true;
    for (const client of this.duplicates) {
      if (client.events.get(eventName)?.length) return true;
    }
    return false;
  }

  unsubscribeFromAPIEvent(eventName, eventHandler, sendMessage = true) {
    const result = super.unsubscribeFromAPIEvent(eventName, eventHandler, sendMessage);
    const receiver = this.isDuplicate ? this.parent.binaryReceiver : this.binaryReceiver;
    receiver?.cancelUnsubscribed();
    return result;
  }

  /** Emit one read-only byte payload; other events and RPCs keep their JSON encoding. */
  async emitBinaryEvent(eventName, payload, options = {}) {
    if (typeof eventName !== 'string' || !eventName) throw new TypeError('eventName is required.');
    const socket = this.isDuplicate ? this.parent.getSocket() : this.socket;
    if (socket?.readyState !== ws.OPEN) {
      await onceMultiple(this, ['connect'], this.messageTimeout);
    }
    const connectedSocket = this.isDuplicate ? this.parent.getSocket() : this.socket;
    return BinaryTransport.sendBinaryEvent(connectedSocket, {
      type: 'event', id: uuid(), moduleName: this.moduleName,
      eventName: `${this.moduleName}.${eventName}`, time: Date.now(),
      excludedClients: options.excludedClients || [], clientIds: options.clientIds, metadata: options.metadata,
    }, payload, async () => {
      const id = uuid();
      const response = onceMultiple(this, [`response::${id}`, 'disconnect', SOCKET_DETACHED], 60000);
      try {
        connectedSocket.send(JSON.stringify({ type: 'binaryeventdrain', moduleName: this.moduleName, id }));
      } catch (error) {
        this.emit(`response::${id}`, { success: false });
        throw error;
      }
      const acknowledgment = await response;
      if (!acknowledgment?.success || connectedSocket.readyState !== ws.OPEN) {
        throw new Error('The binary event relay was interrupted.');
      }
    });
  }

  /**
   * Sends a message.
   * @async
   * @param {object} message 
   * @returns {Promise.<Array, Error>}
   */
  async sendMessage(message) {
    const id = uuid();
    const socket = this.isDuplicate ? this.parent.getSocket() : this.socket;
    const webSocketMessage = Object.assign(
      {},
      message,
      {
        id,
        time: new Date().valueOf(),
        moduleName: this.moduleName,
      },
    );

    if (socket.readyState !== ws.OPEN) {
      try {
        await onceMultiple(this, ['connect'], webSocketMessage.timeout || this.messageTimeout);
      } catch (ex) {
        console.error(`Timeout: Socket is not ready`);
        throw ex;
      }
    }

    let ret;

    try {
      ret = super.sendMessage(webSocketMessage, socket);
    } catch (ex) {
      console.error(`BrokerBase::sendMessage throwed an exception`);
      throw ex;
    }

    return ret;
  }

  /**
   * @private
   */
  addSocketListeners() {
    if (this.isDuplicate) return;

    this.socket.addEventListener('open', this.onOpen);
    this.socket.addEventListener('message', this.onSocketMessage);
    this.socket.addEventListener('error', this.onError);
    this.socket.addEventListener('close', this.onClose);
  }

  removeSocketListeners() {
    this.binaryReceiver?.clear();
    if (!this.socket) return;

    // Invalidate queued writes before settling drain waits, including duplicates.
    BinaryTransport.cancelSocketWrites(this.socket);
    for (const client of [this, ...this.duplicates]) client.emit(SOCKET_DETACHED);

    this.socket.removeEventListener('open', this.onOpen);
    this.socket.removeEventListener('message', this.onSocketMessage);
    this.socket.removeEventListener('error', this.onError);
    this.socket.removeEventListener('close', this.onClose);
  }

  /**
   * @private
   */
  resubscribeModuleEvents() {
    for (const eventName of this.events.keys()) {
      const moduleName = eventName
        .split('.')
        .slice(0, 2)
        .join('.');

      this
        .sendMessage({
          type: 'subscribe',
          eventName,
          targetModuleName: moduleName,
        })
        .catch(new Function());
    }
  }

  /**
   * @async
   * @private
   */
  async onOpen() {
    try {
      this.connected = true;
      this.emit('connect');

      if (this.isDuplicate) {
        await this.ping();
      }

      for (const registrar of this.registrars) {
        await this.registerHandlersToRemote(registrar);
      }

      if (!this.isDuplicate) {
        for (const duplicate of this.duplicates) {
          duplicate.onOpen();
        }
      }
    } catch (ex) {
      console.trace(ex.message);
    }
  }

  /**
   * @private
   * @param {ErrorEvent} err 
   */
  onError(err) {
    if (err.error instanceof Error) {
      err = err.error.message;
    }

    if (!this.isDuplicate) {
      this.logger.trace(err);
    }

    if (!this.isDuplicate) {
      this.logger.warn(`${this.moduleName} couldn't connect to WebSocket server.`);

      for (const duplicate of this.duplicates) {
        duplicate.onError(err);
      }
    }
  }

  /**
   * @private
   */
  onClose(e) {
    this.binaryReceiver?.clear();
    if (this.connected) {
      this.connected = false;
      this.emit('disconnect', e);
      this.events.delete(`${this.serverModuleName}.moduleconnect`);

      if (!this.isDuplicate) {
        for (const duplicate of this.duplicates) {
          duplicate.onClose();
        }
      }
    } else {
      this.emit('reconnectfailure');
    }

    setTimeout(() => this.connect(this.connectOptions), 1000);
  }

  /**
   * Send the local API handler list to the `targetModuleName` so it will relay
   * messages targeting those handlers.
   * @param {string} targetModuleName Module name of the API Server
   * @returns {Promise.<Array, Error>}
   */
  registerHandlersToRemote(targetModuleName) {
    this.registrars.add(targetModuleName);

    return this.sendMessage({
      type: `${targetModuleName}.registerAPIHandlers`,
      data: Array.from(this.apiHandlers.keys()),
      targetModuleName,
    });
  }

  /**
   * Send a message to all remote endpoints telling them not to relay any messages
   * to this module anymore.
   * @async
   * @returns {Promise.<Array, Error>[]}
   */
  async deregisterHandlersFromRemotes() {
    try {
      const promises = [];

      for (const registrar of this.registrars) {
        promises.push(
          this.sendMessage({
            type: `${targetModuleName}.deregisterAPIHandlers`,
            data: Array.from(this.apiHandlers.keys()),
            targetModuleName: registrar,
          })
        );
      }

      return Promise.all(promises);
    } catch (ex) {
      console.trace(ex.message);
    }
  }

  /**
   * Unsubscribes from all subscriptions.
   * @returns {Promise.<Array, Error>[]}
   */
  unsubscribeFromAllEvents() {
    const promises = [];

    for (const eventName of this.events.keys()) {
      promises.push(this.unsubscribeFromAPIEvent(eventName));
    }

    return Promise.all(promises);
  }

  /**
   * Performs cleanup.
   * @async
   */
  async destroy() {
    try {
      if (this.isDuplicate) {
        await Promise.all([
          this.deregisterHandlersFromRemotes(),
          this.unsubscribeFromAllEvents(),
          this.sendMessage({
            type: 'event',
            eventName: `${this.moduleName}.disconnect`,
            targetModuleName: this.serverModuleName,
          }),
        ]);
        this.emit('destroy');
      } else {
        this.socket.close();
        this.removeSocketListeners();
        super.destroy();
      }
    } catch (ex) {
      console.trace(ex.message);
    }
  }

  /** 
   * Register a module's API handlers to RealityHub
   * @async
   * @param {Object.<string, function>} handlers Key will be registered to the API tree. 
   * @param {*} [context=null] Handlers' `this` will be set to this context.
   * The value (function) will handle the API calls. 
   * @param {string} [remote='hub.core'] Remote 
   * @example
   * // server.js
   * brokerClient.registerAPIHandlers(this, {
   *   addNumbers: function (number1, number2) {
   *     return number1 + number2;
   *   },
   * }).catch((ex) => console.trace(ex));
   * 
   * // client.js
   * brokerClient.api.moduleVendor.moduleName.addNumber(3, 5)
   *   .then((result) => {
   *     // Will log 15
   *     console.log(result);
   *   })
   *   .catch((ex) => console.trace(ex));
   * @returns {Promise}
   */
  async registerAPIHandlers(handlers, context = null, remote = 'hub.core') {
    for (const [handlerName, handler] of Object.entries(handlers)) {
      this.registerAPIHandler(handlerName, handler.bind(context));
    }

    return this.registerHandlersToRemote(remote);
  }

  /**
   * Third-party modules can use this method to initialize a BrokerClient
   * and register themselves to RealityHub.
   * @async
   * @static
   * @param {{ clientModuleName?: string, menuTitle?: string, moduleName: string, serverURL: string, webSocketURL?: string, hub: {host: string, port: number }}} params Parameters
   * @param {string} [params.clientModuleName] Client Module Name (`<vendor>.<client module name>`)
   * @param {string} [params.menuTitle] Menu Title
   * @param {string} params.moduleName Backend Module Name (`<vendor>.<backend module name>`)
   * @param {string} params.serverURL Your module has to serve your client files over HTTP or HTTPS.
   * RealityHub will look for an `index.js` file in this path. This script file will be imported
   * by RealityHub's `index.html` via a `<script type="module">` tag. Relative paths in your scripts
   * will be proxied by RealityHub.
   * @param {string} [params.webSocketURL="/core"] WebSocket URL to connect. RealityHub's API Server 
   * is serving at `/core` by default. *(Default: /core)* 
   * @param {{ host: string, port: number }} params.hub RealityHub connection parameters
   * @param {string} params.hub.host RealityHub hostname or IP address
   * @param {string} params.hub.port RealityHub port
   * @returns {Promise<BrokerClient, Error>} A BrokerClient instance.
   */
  static async initModule(params) {
    const { moduleName, serverURL, hub, webSocketURL = '/core', clientModuleName, menuTitle } = params;
    const hubClient = new BrokerClient({ moduleName, webSocketURL });

    hubClient.connect(hub);
    await hubClient.getConnectPromise();
    if (!serverURL) return hubClient;

    await hubClient.api.hub.core.registerProxyURL({ moduleName, serverURL, clientModuleName, menuTitle });
    return hubClient;
  }
}
