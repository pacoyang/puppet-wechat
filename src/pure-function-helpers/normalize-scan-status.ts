import { ScanStatus } from 'wechaty-puppet'

export function normalizeScanStatus (
  status: number,
): ScanStatus {
  switch (status) {
    case 0:
      return ScanStatus.Waiting

    case 200:
      return ScanStatus.Confirmed

    case 201:
      return ScanStatus.Scanned

    case 400:
    case 408:
      // 408: no scan yet; 400: QR code expired
      return ScanStatus.Timeout

    default:
      throw new Error('unsupported scan status: ' + status)
  }
}
