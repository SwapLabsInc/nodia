import jsQR from 'jsqr'

// Looks for a QR code in the camera picture. Frames are never kept and never leave this function.
export async function scan(
  video: HTMLVideoElement,
  found: (text: string) => boolean,
  signal: AbortSignal
) {
  const stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } },
    audio: false
  })
  const stop = () => stream.getTracks().forEach((track) => track.stop())
  if (signal.aborted) return stop()
  signal.addEventListener('abort', stop, { once: true })
  video.srcObject = stream
  await video.play()
  const canvas = document.createElement('canvas')
  const context = canvas.getContext('2d', { willReadFrequently: true })!
  const look = () => {
    if (signal.aborted) return
    if (video.videoWidth) {
      const scale = Math.min(1, 800 / Math.max(video.videoWidth, video.videoHeight))
      canvas.width = video.videoWidth * scale
      canvas.height = video.videoHeight * scale
      context.drawImage(video, 0, 0, canvas.width, canvas.height)
      const { data } = context.getImageData(0, 0, canvas.width, canvas.height)
      const code = jsQR(data, canvas.width, canvas.height, { inversionAttempts: 'attemptBoth' })
      if (code?.data && found(code.data)) return
    }
    setTimeout(look, 120)
  }
  look()
}
