import nodemailer from 'nodemailer'
import type { VerificationEmailSender } from './auth.js'

export class EmailDeliveryError extends Error {
  constructor() {
    super('Email could not be delivered.')
    this.name = 'EmailDeliveryError'
  }
}

export interface ConfiguredEmailSender {
  configured: boolean
  sender: VerificationEmailSender
  invitationSender: {
    send(
      email: string,
      groupName: string,
      inviterName: string,
      role: 'admin' | 'member',
      invitationUrl: string,
    ): Promise<void>
  }
}

export function createVerificationEmailSender(
  environment: NodeJS.ProcessEnv,
): ConfiguredEmailSender {
  const settingNames = [
    'SMTP_HOST',
    'SMTP_PORT',
    'SMTP_USER',
    'SMTP_PASSWORD',
    'SMTP_SECURE',
    'MAIL_FROM',
  ] as const
  const configuredValues = settingNames.map((name) =>
    Boolean(environment[name]),
  )

  if (configuredValues.every((configured) => !configured)) {
    return {
      configured: false,
      sender: {
        async send() {
          throw new Error('Email delivery is not configured.')
        },
      },
      invitationSender: {
        async send() {
          throw new Error('Email delivery is not configured.')
        },
      },
    }
  }

  const missingSettings = settingNames.filter((name) => !environment[name])
  if (missingSettings.length > 0) {
    throw new Error(
      `Incomplete email configuration. Set: ${missingSettings.join(', ')}.`,
    )
  }

  const port = Number(environment.SMTP_PORT)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('SMTP_PORT must be an integer between 1 and 65535.')
  }

  const secure = environment.SMTP_SECURE
  if (secure !== 'true' && secure !== 'false') {
    throw new Error('SMTP_SECURE must be either true or false.')
  }

  const transport = nodemailer.createTransport({
    host: environment.SMTP_HOST,
    port,
    secure: secure === 'true',
    requireTLS: secure !== 'true',
    auth: {
      user: environment.SMTP_USER,
      pass: environment.SMTP_PASSWORD,
    },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
  })

  return {
    configured: true,
    sender: {
      async send(email, displayName, verificationUrl) {
        try {
          await transport.sendMail({
            from: environment.MAIL_FROM,
            to: email,
            subject: 'Xác minh tài khoản TaskFlow',
            text: `Xin chào ${displayName},\n\nVui lòng mở liên kết sau để xác minh email và kích hoạt tài khoản TaskFlow. Liên kết có hiệu lực trong 24 giờ:\n\n${verificationUrl}\n\nNếu bạn không yêu cầu tạo tài khoản, hãy bỏ qua email này.`,
          })
        } catch {
          console.error('Verification email delivery failed.')
          throw new EmailDeliveryError()
        }
      },
    },
    invitationSender: {
      async send(email, groupName, inviterName, role, invitationUrl) {
        try {
          await transport.sendMail({
            from: environment.MAIL_FROM,
            to: email,
            subject: `Lời mời tham gia nhóm ${groupName} trên TaskFlow`,
            text: `Xin chào,\n\n${inviterName} đã mời bạn tham gia nhóm "${groupName}" với vai trò ${role === 'admin' ? 'Quản trị viên' : 'Thành viên'}.\n\nĐăng nhập TaskFlow bằng email này để xem và chấp nhận lời mời:\n\n${invitationUrl}\n\nLiên kết có hiệu lực trong 7 ngày.`,
          })
        } catch {
          console.error('Group invitation email delivery failed.')
          throw new EmailDeliveryError()
        }
      },
    },
  }
}
