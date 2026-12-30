/**
 * 传输抽象：一条能收发文本帧的连接。
 * 真实的 WebSocket、内存链路、测试打桩都实现它；运行时只认这个接口。
 */
export interface CloseReason {
  code: string;
  detail: string;
  /** 是不是对端或网络断的（而不是自己主动关闭）。 */
  remote: boolean;
}

export interface WireTransport {
  /** 建立连接。打开成功就 resolve；打不开就 reject。 */
  open(): Promise<void>;
  /** 关闭。之后不再触发任何回调。 */
  close(): void;
  /** 发送一帧文本。没有打开时抛 PortError（code 为 offline）。 */
  send(frame: string): void;
  onFrame(handler: (frame: string) => void): void;
  onClose(handler: (reason: CloseReason) => void): void;
  isOpen(): boolean;
}
