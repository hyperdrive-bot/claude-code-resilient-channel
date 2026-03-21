/**
 * TelegramTransport — Two-way Telegram bot transport
 *
 * Polls Telegram for messages and forwards them as channel events.
 * Supports text, voice notes, audio, photos, documents, and video.
 * Files are downloaded to ~/.claude/channels/{name}/inbox/ and passed as file_path in meta.
 *
 * Config:
 *   TELEGRAM_BOT_TOKEN — bot token from @BotFather
 *   Allowlist managed via pairing flow or manual config.
 */

import TelegramBot from 'node-telegram-bot-api'
import { mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import type { ChannelTransport, InboundEvent } from './types.js'

export class TelegramTransport implements ChannelTransport {
  name = 'telegram'
  onEvent: (event: InboundEvent) => void = () => {}

  private bot: TelegramBot
  private token: string
  private inboxDir: string

  constructor(token: string, inboxDir?: string) {
    this.token = token
    this.bot = new TelegramBot(token, { polling: false })
    this.inboxDir = inboxDir ?? join(
      process.env.HOME || '~',
      '.claude', 'channels', 'resilient-telegram', 'inbox',
    )
    mkdirSync(this.inboxDir, { recursive: true })
  }

  async start(): Promise<void> {
    this.bot.startPolling({ restart: true })

    this.bot.on('message', async (msg) => {
      const senderId = String(msg.from?.id ?? 'unknown')
      const chatId = String(msg.chat.id)
      const baseRouting = {
        chat_id: chatId,
        sender_name: msg.from?.first_name ?? 'unknown',
        sender_username: msg.from?.username ?? '',
      }
      const timestamp = new Date(msg.date * 1000).toISOString()
      const externalId = String(msg.message_id)

      // Determine file to download (if any)
      let fileId: string | undefined
      let fileName: string | undefined
      let content = msg.text || msg.caption || ''

      if (msg.voice) {
        fileId = msg.voice.file_id
        fileName = `voice-${Date.now()}.ogg`
        content = content || '(voice message)'
      } else if (msg.audio) {
        fileId = msg.audio.file_id
        fileName = msg.audio.file_name || `audio-${Date.now()}.mp3`
        content = content || `(audio: ${fileName})`
      } else if (msg.document) {
        fileId = msg.document.file_id
        fileName = msg.document.file_name || `file-${Date.now()}`
        content = content || `(file: ${fileName})`
      } else if (msg.photo && msg.photo.length > 0) {
        // Get highest resolution photo
        const photo = msg.photo[msg.photo.length - 1]
        fileId = photo.file_id
        fileName = `photo-${Date.now()}.jpg`
        content = content || '(photo)'
      } else if (msg.video) {
        fileId = msg.video.file_id
        fileName = msg.video.file_name || `video-${Date.now()}.mp4`
        content = content || `(video: ${fileName})`
      } else if (msg.video_note) {
        fileId = msg.video_note.file_id
        fileName = `videonote-${Date.now()}.mp4`
        content = content || '(video note)'
      } else if (msg.sticker) {
        fileId = msg.sticker.file_id
        fileName = `sticker-${Date.now()}.webp`
        content = content || `(sticker: ${msg.sticker.emoji || ''})`
      }

      // Skip messages with no content and no file
      if (!content && !fileId) return

      let filePath: string | undefined
      let extraFiles: string[] | undefined

      if (fileId) {
        try {
          filePath = await this.downloadFile(fileId, fileName!)
          console.error(`[telegram] Downloaded ${fileName} → ${filePath}`)

          // Auto-transcribe voice/audio
          const isAudio = msg.voice || msg.audio ||
            fileName?.endsWith('.ogg') || fileName?.endsWith('.mp3') ||
            fileName?.endsWith('.m4a') || fileName?.endsWith('.wav')
          const isVideo = msg.video || msg.video_note ||
            fileName?.endsWith('.mp4') || fileName?.endsWith('.mov') ||
            fileName?.endsWith('.avi') || fileName?.endsWith('.mkv')

          if (isAudio && process.env.OPENAI_API_KEY) {
            try {
              const transcript = await this.transcribeAudio(filePath)
              content = `[Voice transcription]: ${transcript}`
              console.error(`[telegram] Transcribed ${fileName} (${transcript.length} chars)`)
            } catch (err) {
              console.error(`[telegram] WARN: Transcription failed: ${err}`)
              content += ' (transcription failed — file attached)'
            }
          } else if (isVideo && process.env.OPENAI_API_KEY) {
            try {
              const result = await this.processVideo(filePath, fileName!)
              content = result.content
              filePath = result.screenshotPaths[0]
              extraFiles = result.screenshotPaths.slice(1)
              console.error(`[telegram] Processed video: ${result.screenshotPaths.length} frames, transcript=${result.transcript.length} chars`)
            } catch (err) {
              console.error(`[telegram] WARN: Video processing failed: ${err}`)
              content += ' (video processing failed — file attached)'
            }
          }
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err)
          console.error(`[telegram] WARN: Failed to download ${fileName}: ${errMsg}`)
          content += ` (download failed: ${errMsg})`
        }
      }

      const event: InboundEvent = {
        externalId,
        senderId,
        content,
        routing: baseRouting,
        timestamp,
        filePath,
        fileName,
        extraFiles,
      }

      this.onEvent(event)
    })

    this.bot.on('polling_error', (err) => {
      console.error(`[telegram] Polling error: ${err.message} — will retry`)
    })

    console.error('[telegram] Bot polling started')
  }

  async stop(): Promise<void> {
    await this.bot.stopPolling()
    console.error('[telegram] Bot polling stopped')
  }

  async send(destination: string, text: string): Promise<void> {
    await this.bot.sendMessage(destination, text, { parse_mode: 'Markdown' })
  }

  private async downloadFile(fileId: string, fileName: string): Promise<string> {
    let fileLink: string
    try {
      fileLink = await this.bot.getFileLink(fileId)
    } catch (err: any) {
      // Telegram returns 400 for files > 20MB
      const msg = err?.message || String(err)
      if (msg.includes('file is too big') || msg.includes('400')) {
        throw new Error(`File too large for Telegram Bot API (max 20MB). Send as a compressed video or shorter clip.`)
      }
      throw err
    }
    const response = await fetch(fileLink)
    if (!response.ok) throw new Error(`Download failed: HTTP ${response.status}`)
    const buffer = Buffer.from(await response.arrayBuffer())
    const filePath = join(this.inboxDir, fileName)
    writeFileSync(filePath, buffer)
    return filePath
  }

  private async transcribeAudio(filePath: string): Promise<string> {
    const { readFileSync } = await import('fs')
    const file = readFileSync(filePath)
    const formData = new FormData()
    formData.append('file', new Blob([file]), filePath.split('/').pop()!)
    formData.append('model', 'whisper-1')

    const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
      body: formData,
    })

    if (!res.ok) throw new Error(`Whisper API ${res.status}: ${await res.text()}`)
    const data = await res.json() as { text: string }
    return data.text
  }

  private async processVideo(
    videoPath: string,
    fileName: string,
  ): Promise<{ content: string; transcript: string; screenshotPaths: string[] }> {
    const { execSync } = await import('child_process')
    const baseName = fileName.replace(/\.[^.]+$/, '')

    // 1. Extract audio and transcribe
    const audioPath = join(this.inboxDir, `${baseName}-audio.mp3`)
    let transcript = ''
    try {
      execSync(`ffmpeg -i "${videoPath}" -vn -acodec mp3 -y "${audioPath}" 2>/dev/null`)
      transcript = await this.transcribeAudio(audioPath)
    } catch {
      transcript = '(no audio track or transcription failed)'
    }

    // 2. Get video duration
    let duration = 10
    try {
      const durationStr = execSync(
        `ffprobe -v error -show_entries format=duration -of csv=p=0 "${videoPath}" 2>/dev/null`,
      ).toString().trim()
      duration = parseFloat(durationStr) || 10
    } catch {}

    // 3. Extract key frames — up to 4 evenly spaced screenshots
    const numFrames = Math.min(4, Math.max(1, Math.floor(duration / 5)))
    const screenshotPaths: string[] = []

    for (let i = 0; i < numFrames; i++) {
      const time = numFrames === 1 ? duration / 2 : (duration * i) / (numFrames - 1)
      const ssPath = join(this.inboxDir, `${baseName}-frame-${i}.jpg`)
      try {
        execSync(`ffmpeg -ss ${time.toFixed(1)} -i "${videoPath}" -frames:v 1 -q:v 2 -y "${ssPath}" 2>/dev/null`)
        screenshotPaths.push(ssPath)
      } catch {}
    }

    // 4. Build rich content
    const parts = [`[Video: ${fileName}, ${duration.toFixed(0)}s]`]
    if (transcript && transcript !== '(no audio track or transcription failed)') {
      parts.push(`[Audio transcription]: ${transcript}`)
    }
    if (screenshotPaths.length > 0) {
      parts.push(`[${screenshotPaths.length} key frames extracted — see file_path attributes]`)
    }

    return {
      content: parts.join('\n'),
      transcript,
      screenshotPaths,
    }
  }
}
