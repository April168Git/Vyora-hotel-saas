/** EMVCo "Thai QR" payload for a PromptPay transfer with a fixed amount. */
const field = (id: string, value: string) => id + String(value.length).padStart(2, '0') + value;

export function crc16(text: string) {
  let crc = 0xffff;
  for (const byte of Buffer.from(text, 'ascii')) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

export function promptPayPayload(id: string, satang: number) {
  const digits = id.replace(/\D/g, '');
  // 10 digits = mobile number, 13 = national/tax ID, 15 = e-wallet
  const target = digits.length === 15 ? field('03', digits)
    : digits.length === 13 ? field('02', digits)
    : field('01', digits.replace(/^0/, '66').padStart(13, '0'));
  const body = field('00', '01') + field('01', '12') + field('29', field('00', 'A000000677010111') + target)
    + field('58', 'TH') + field('53', '764') + field('54', (satang / 100).toFixed(2)) + '6304';
  return body + crc16(body);
}
