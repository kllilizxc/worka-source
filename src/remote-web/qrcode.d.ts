/** Only the offline browser SVG encoder is used. No filesystem or network API. */
declare module 'qrcode' {
  const QRCode: {
    toString(text: string, options: { type: 'svg'; margin: number; errorCorrectionLevel: 'M' }): Promise<string>;
  };
  export default QRCode;
}
