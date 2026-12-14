/**
 * MODI+ (모디플러스) 엔트리 하드웨어 연결 모듈
 *
 * 통신 규격은 LUXROBO/pymodi-plus 를 기준으로 한다.
 *  - USB 직렬(921600bps)로 JSON 한 덩어리씩 주고받는다: {"c":명령,"s":보낸곳,"d":받는곳,"b":base64데이터,"l":길이}
 *  - c=0x00 상태(health), 0x05 모듈 정보, 0x1F 센서 값, 0x03 센서 값 요청, 0x04 출력 설정
 *
 * 엔트리(브라우저)와 주고받는 값
 *  - 엔트리로 보냄  : modules = { button:[{...}], dial:[...], led:[{id}], ... }  (종류별, 연결된 순서)
 *  - 엔트리에서 받음: cmd = { 키: {seq, t:종류, i:몇 번째, p:속성번호, v:[[자료형, 값], ...]} }
 *                     start = 숫자(바뀌면 실행 시작 절차), reset = 숫자(바뀌면 실행 종료 절차)
 *
 * 시작·종료 절차는 모디플래닛/레츠모디의 실시간 모드와 같다.
 *  - 연결할 때 : 모듈 찾기만 한다 (올려 둔 프로그램을 지우지 않는다)
 *  - 시작할 때 : 재시작 → 1초 대기 → 실행(자동 동작 끔)
 *  - 끝낼 때   : 재시작 → 정지
 */
const BROADCAST_ID = 0xfff;

const CMD = {
    HEALTH: 0x00,
    GET_PROPERTY: 0x03,
    SET_PROPERTY: 0x04,
    ASSIGN_ID: 0x05,
    FIND_ID: 0x08,
    SET_STATE: 0x09,
    CHANNEL: 0x1f,
    FIND_NETWORK_ID: 0x28,
};

const STATE = { RUN: 0, STOP: 3, RESET: 6 };

// uuid 상위 비트 → 모듈 종류
const MODULE_TYPES = {
    0x10: 'battery',
    0x2000: 'env',
    0x2010: 'imu',
    0x2030: 'button',
    0x2040: 'dial',
    0x2070: 'joystick',
    0x2080: 'tof',
    0x4000: 'display',
    0x4010: 'motorA', // 모디플래닛과 같이 모터 A/B 를 따로 센다
    0x4011: 'motorB',
    0x4020: 'led',
    0x4030: 'speaker',
};

// 종류별로 구독할 센서 속성과, 받은 바이트를 값으로 푸는 방법
const u16 = (b, o) => (b.length >= o + 2 ? b.readUInt16LE(o) : 0);
const s16 = (b, o) => (b.length >= o + 2 ? b.readInt16LE(o) : 0);
const f32 = (b, o) => (b.length >= o + 4 ? Math.round(b.readFloatLE(o) * 100) / 100 : 0);

const READERS = {
    button: {
        2: (b) => ({
            clicked: u16(b, 0) === 100,
            doubleClicked: u16(b, 2) === 100,
            pressed: u16(b, 4) === 100,
            toggled: u16(b, 6) === 100,
        }),
    },
    dial: { 2: (b) => ({ turn: s16(b, 0), speed: s16(b, 2) }) },
    tof: { 2: (b) => ({ distance: f32(b, 0) }) },
    env: {
        2: (b) => ({
            illuminance: s16(b, 0),
            temperature: s16(b, 2),
            humidity: s16(b, 4),
            volume: s16(b, 6),
        }),
        // 색상 감지 (환경 모듈 2.0 이상): 각 색의 비율(0~100), 색 번호(1 빨강 2 초록 3 파랑 4 흰색 5 검정, 0 모름), 밝기
        3: (b) => ({
            red: u16(b, 0),
            green: u16(b, 2),
            blue: u16(b, 4),
            white: u16(b, 6),
            black: u16(b, 8),
            colorClass: b.length > 10 ? b.readUInt8(10) : 0,
            brightness: b.length > 11 ? b.readUInt8(11) : 0,
        }),
    },
    imu: {
        2: (b) => ({ roll: f32(b, 0), pitch: f32(b, 4), yaw: f32(b, 8) }),
        3: (b) => ({ accX: f32(b, 0), accY: f32(b, 4), accZ: f32(b, 8) }),
        4: (b) => ({ gyroX: f32(b, 0), gyroY: f32(b, 4), gyroZ: f32(b, 8) }),
        5: (b) => ({ vibration: f32(b, 0) }),
    },
    joystick: {
        2: (b) => ({ x: s16(b, 0), y: s16(b, 2) }),
        3: (b) => ({ direction: { 100: 'up', '-100': 'down', '-50': 'left', 50: 'right' }[s16(b, 0)] || 'origin' }),
    },
};
const MOTOR_READER = { 2: (b) => ({ angle: u16(b, 0), speed: u16(b, 2) }) };
READERS.motorA = MOTOR_READER;
READERS.motorB = MOTOR_READER;

const SAMPLING_FREQ = 91; // 측정 주기(ms) = (100 - 91) * 11 ≒ 99ms
const PROPERTY_STALE_MS = 2000; // 이 시간 동안 값이 안 오면 다시 요청
const MODULE_TIMEOUT_MS = 3000; // 이 시간 동안 소식이 없으면 빠진 것으로 본다
const DISPLAY_TEXT_CHUNK = 24;

function packValue(type, value) {
    let buf;
    switch (type) {
        case 'u8':
            buf = Buffer.alloc(1);
            buf.writeUInt8(Math.max(0, Math.min(255, Math.round(value) || 0)));
            return buf;
        case 's8':
            buf = Buffer.alloc(1);
            buf.writeInt8(Math.max(-128, Math.min(127, Math.round(value) || 0)));
            return buf;
        case 'u16':
            buf = Buffer.alloc(2);
            buf.writeUInt16LE(Math.max(0, Math.min(65535, Math.round(value) || 0)));
            return buf;
        case 's16':
            buf = Buffer.alloc(2);
            buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(value) || 0)));
            return buf;
        case 'u32':
            buf = Buffer.alloc(4);
            buf.writeUInt32LE(Math.max(0, Math.min(4294967295, Math.round(value) || 0)));
            return buf;
        case 's32':
            buf = Buffer.alloc(4);
            buf.writeInt32LE(Math.max(-2147483648, Math.min(2147483647, Math.round(value) || 0)));
            return buf;
        case 'float':
            buf = Buffer.alloc(4);
            buf.writeFloatLE(Number(value) || 0);
            return buf;
        case 'string':
            return Buffer.from(String(value), 'utf8');
        default:
            return Buffer.alloc(0);
    }
}

function makeMessage(command, source, destination, bytes) {
    const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    return JSON.stringify({
        c: command,
        s: source,
        d: destination,
        b: data.toString('base64'),
        l: data.length,
    });
}

class ModiPlus {
    constructor() {
        this.resetState();
    }

    resetState() {
        this.buffer = '';
        this.modules = {}; // id → { id, type, order, lastHealth, values, props:{번호:{value시각, 요청시각}} }
        this.orderCounter = 0;
        this.sendQueue = []; // 장치로 보낼 JSON 문자열
        this.lastSeq = {}; // 명령 키 → 마지막으로 처리한 seq
        this.lastReset = undefined;
        this.lastStart = undefined;
        this.waitUntil = 0;
        this.sessionActive = true; // 정지 상태에서는 모듈이 센서 값을 보내지 않으므로 요청하지 않는다
        this.started = false;
    }

    /* ---------- entry-hw 가 부르는 함수들 ---------- */

    init(handler, config) {}

    setSerialPort(serialPort) {
        this.serialPort = serialPort;
    }

    // 연결 확인: 모듈 찾기 요청을 보내고, JSON 응답이 오면 모디플러스로 판단한다
    requestInitialData() {
        return makeMessage(CMD.FIND_ID, 0, BROADCAST_ID, [0xff, 0x0f]);
    }

    checkInitialData(data, config) {
        const text = data.toString();
        if (text.indexOf('"c":') >= 0) {
            this.handleLocalData(data);
            return true;
        }
        return undefined;
    }

    validateLocalData(data) {
        return true;
    }

    // 장치 → PC
    handleLocalData(data) {
        this.buffer += data.toString();
        if (this.buffer.length > 100000) {
            this.buffer = '';
        }
        for (;;) {
            const start = this.buffer.indexOf('{');
            if (start < 0) {
                this.buffer = '';
                return;
            }
            const end = this.buffer.indexOf('}', start);
            if (end < 0) {
                this.buffer = this.buffer.slice(start);
                return;
            }
            const text = this.buffer.slice(start, end + 1);
            this.buffer = this.buffer.slice(end + 1);
            try {
                this.handleMessage(JSON.parse(text));
            } catch (e) {
                // 깨진 덩어리는 버린다
            }
        }
    }

    // PC → 장치 (일정 주기로 불리며, 한 번에 한 덩어리씩 보낸다)
    requestLocalData() {
        if (!this.started) {
            this.started = true;
            this.sendQueue.push(makeMessage(CMD.FIND_ID, 0, BROADCAST_ID, [0xff, 0x0f]));
        }
        this.housekeeping();
        if (Date.now() < this.waitUntil || !this.sendQueue.length) {
            return null;
        }
        const next = this.sendQueue.shift();
        if (typeof next === 'string') {
            return next;
        }
        if (next.wait) {
            // 대기 항목: 이 시간 동안은 아무것도 보내지 않는다
            this.waitUntil = Date.now() + next.wait;
            return null;
        }
        return next.message;
    }

    // PC → 엔트리
    requestRemoteData(handler) {
        const result = {};
        Object.values(this.modules)
            .sort((a, b) => a.order - b.order)
            .forEach((module) => {
                if (!result[module.type]) {
                    result[module.type] = [];
                }
                result[module.type].push(Object.assign({ id: module.id }, module.values));
            });
        handler.write('modules', result);
    }

    // 엔트리 → PC
    handleRemoteData(handler) {
        // 시작·정지 신호가 한꺼번에 도착하면 나중에 눌린 쪽이 마지막에 적용되게 한다
        const start = handler.read('start');
        const reset = handler.read('reset');
        const startChanged = start !== undefined && start !== this.lastStart;
        const resetChanged = reset !== undefined && reset !== this.lastReset;
        if (startChanged || resetChanged) {
            this.lastStart = start;
            this.lastReset = reset;
            this.lastSeq = {};
            const startIsLatest = startChanged && (!resetChanged || start > reset);
            if (startIsLatest) {
                this.beginSession();
            } else {
                this.endSession();
            }
        }

        const commands = handler.read('cmd');
        if (!commands || typeof commands !== 'object') {
            return;
        }
        Object.keys(commands)
            .map((key) => ({ key, command: commands[key] }))
            .filter(({ key, command }) => command && command.seq !== this.lastSeq[key])
            .sort((a, b) => a.command.seq - b.command.seq)
            .forEach(({ key, command }) => {
                this.lastSeq[key] = command.seq;
                this.runCommand(command, key);
            });
    }

    connect() {}

    disconnect(connect) {
        this.endSession();
        const serialPort = this.serialPort;
        const rest = this.sendQueue.splice(0).filter((item) => typeof item === 'string' || item.message);
        if (serialPort && serialPort.isOpen) {
            rest.forEach((item) => serialPort.write(typeof item === 'string' ? item : item.message));
            serialPort.drain(() => connect.close());
        } else {
            connect.close();
        }
    }

    reset() {
        this.resetState();
    }

    /* ---------- 내부 동작 ---------- */

    // 모듈 상태 바꾸기. 실행(RUN)은 [0, 2](자동 동작 끔) 두 바이트, 나머지는 [상태, 0 ...] 여덟 바이트
    stateMessage(destination, moduleState) {
        if (moduleState === STATE.RUN) {
            return makeMessage(CMD.SET_STATE, 0, destination, [0x00, 0x02]);
        }
        return makeMessage(CMD.SET_STATE, 0, destination, [moduleState, 0, 0, 0, 0, 0, 0, 0]);
    }

    // 밀려 있던 출력 명령과 대기를 버린다
    clearPendingOutputs() {
        this.sendQueue = this.sendQueue.filter((item) => typeof item === 'string');
        this.waitUntil = 0;
    }

    // 재시작하면 모듈이 센서 값 보내기를 멈추므로 다시 요청하게 한다
    resubscribe() {
        Object.values(this.modules).forEach((module) => {
            module.props = {};
        });
    }

    // 실행 시작: 재시작 → 1초 대기 → 실행 → 1초 대기
    // (실행 직후 바로 보낸 명령은 모듈이 받지 못한다. 모디플래닛도 시작 후 2초 뒤에 블록을 실행한다)
    beginSession() {
        this.clearPendingOutputs();
        this.sendQueue.push(this.stateMessage(BROADCAST_ID, STATE.RESET));
        this.sendQueue.push({ wait: 1000 });
        this.sendQueue.push(this.stateMessage(BROADCAST_ID, STATE.RUN));
        this.sendQueue.push({ wait: 1000 });
        this.sessionActive = true;
        this.resubscribe();
    }

    // 실행 종료: 재시작 → 정지 (재시작으로 모터·LED·스피커·디스플레이가 꺼진다)
    endSession() {
        this.clearPendingOutputs();
        this.sendQueue.push(this.stateMessage(BROADCAST_ID, STATE.RESET));
        this.sendQueue.push(this.stateMessage(BROADCAST_ID, STATE.STOP));
        this.sessionActive = false;
        // 정지 상태에서는 값이 갱신되지 않으므로, 옛 값이 남지 않게 비운다
        Object.values(this.modules).forEach((module) => {
            module.values = {};
            module.props = {};
        });
    }

    handleMessage(message) {
        switch (message.c) {
            case CMD.HEALTH:
                this.onHealth(message);
                break;
            case CMD.ASSIGN_ID:
                this.onAssignId(message);
                break;
            case CMD.CHANNEL:
                this.onChannel(message);
                break;
            default:
                break;
        }
    }

    onHealth(message) {
        const id = message.s;
        const module = this.modules[id];
        if (!module) {
            // 처음 보는 모듈이면 정보를 요청한다
            this.sendQueue.push(makeMessage(CMD.FIND_ID, 0, id, [0xff, 0x0f]));
            this.sendQueue.push(makeMessage(CMD.FIND_NETWORK_ID, 0, id, [0xff, 0x0f]));
            return;
        }
        module.lastHealth = Date.now();
    }

    onAssignId(message) {
        const id = message.s;
        const data = Buffer.from(message.b || '', 'base64');
        if (data.length < 6) {
            return;
        }
        // uuid 6바이트 중 상위 2바이트가 모듈 종류
        const typeNumber = data.readUInt16LE(4);
        const type = MODULE_TYPES[typeNumber] || 'network';

        if (!this.modules[id]) {
            this.modules[id] = {
                id,
                type,
                order: this.orderCounter++,
                lastHealth: Date.now(),
                values: {},
                props: {},
            };
        } else {
            this.modules[id].lastHealth = Date.now();
        }
    }

    onChannel(message) {
        const module = this.modules[message.s];
        const property = message.d;
        // 정지한 뒤 늦게 도착한 값은 버린다 (화면에 옛 값이 남지 않게)
        if (!module || !this.sessionActive || property === 0 || property === 1) {
            return;
        }
        const reader = READERS[module.type] && READERS[module.type][property];
        if (!reader) {
            return;
        }
        Object.assign(module.values, reader(Buffer.from(message.b || '', 'base64')));
        if (!module.props[property]) {
            module.props[property] = {};
        }
        module.props[property].updatedAt = Date.now();
    }

    // 빠진 모듈 정리, 센서 값 구독 유지
    housekeeping() {
        const now = Date.now();
        Object.values(this.modules).forEach((module) => {
            if (now - module.lastHealth > MODULE_TIMEOUT_MS) {
                delete this.modules[module.id];
                return;
            }
            const readers = READERS[module.type];
            if (!readers || !this.sessionActive) {
                return;
            }
            Object.keys(readers).forEach((key) => {
                const property = Number(key);
                const state = module.props[property] || (module.props[property] = {});
                const stale = !state.updatedAt || now - state.updatedAt > PROPERTY_STALE_MS;
                const recentlyAsked = state.requestedAt && now - state.requestedAt < 1000;
                if (stale && !recentlyAsked) {
                    state.requestedAt = now;
                    this.sendQueue.push(
                        makeMessage(CMD.GET_PROPERTY, 0, module.id, [property, 0, SAMPLING_FREQ, 0])
                    );
                }
            });
        });
    }

    modulesOfType(type) {
        return Object.values(this.modules)
            .filter((module) => module.type === type)
            .sort((a, b) => a.order - b.order);
    }

    // 엔트리에서 온 명령 하나를 장치로 보낼 메시지로 바꾼다
    runCommand(command, key) {
        const module = this.modulesOfType(command.t)[command.i || 0];
        if (!module || !Array.isArray(command.v)) {
            return;
        }
        // 같은 키로 아직 못 보낸 명령이 있으면 버리고 최신 것만 남긴다 (명령이 밀려 쌓이는 것을 막는다)
        this.sendQueue = this.sendQueue.filter((item) => typeof item === 'string' || item.key !== key);
        this.pushSetProperty(module.id, command.p, command.v, key);
    }

    pushSetProperty(id, property, values, key) {
        const push = (message) => this.sendQueue.push(key ? { key, message } : message);
        // 디스플레이 글자는 24바이트씩 나누어 보낸다 (끝에 0 을 붙인다)
        if (values.length === 1 && values[0][0] === 'text') {
            const bytes = Buffer.concat([Buffer.from(String(values[0][1]), 'utf8'), Buffer.alloc(1)]);
            for (let i = 0; i < bytes.length; i += DISPLAY_TEXT_CHUNK) {
                push(makeMessage(CMD.SET_PROPERTY, property, id, bytes.slice(i, i + DISPLAY_TEXT_CHUNK)));
            }
            return;
        }
        const bytes = Buffer.concat(values.map(([type, value]) => packValue(type, value)));
        push(makeMessage(CMD.SET_PROPERTY, property, id, bytes));
    }
}

module.exports = new ModiPlus();
