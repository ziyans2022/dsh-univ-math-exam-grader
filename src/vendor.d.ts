declare module 'pngjs' {
  export class PNG {
    width: number
    height: number
    data: Buffer
    constructor(options?: { width?: number; height?: number })
    static bitblt(src: PNG, dst: PNG, srcX: number, srcY: number, width: number, height: number, deltaX: number, deltaY: number): void
    static sync: {
      read(buffer: Buffer): PNG
      write(png: PNG): Buffer
    }
  }
}
