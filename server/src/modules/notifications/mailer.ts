import nodemailer from 'nodemailer';

/**
 * Unified Transactional Mailer with automatic environment fallback:
 *  1. Resend HTTPS API (`RESEND_API_KEY`) — fastest & firewall-safe primary path
 *  2. SMTP via `nodemailer` (`SMTP_HOST` + auth) — works with SES, Brevo, Workspace, Mailpit
 *  3. Dev Console / Preview Fallback — logs payload cleanly with zero config needed locally
 */

export type MailProviderType = 'RESEND' | 'SMTP' | 'DEV_PREVIEW';

export interface SendMailInput {
  to: string;
  subject: string;
  html: string;
  text: string;
}

export interface SendMailResult {
  success: boolean;
  provider: MailProviderType;
  messageId?: string;
  previewOnly: boolean;
}

export interface MailerConfig {
  preferredProvider: 'AUTO' | 'RESEND' | 'SMTP';
  resendApiKey?: string;
  smtpHost?: string;
  smtpPort: number;
  smtpSecure: boolean;
  smtpUser?: string;
  smtpPass?: string;
  from: string;
  smtpFrom: string;
}

function readMailerConfig(env: NodeJS.ProcessEnv = process.env): MailerConfig {
  const port = parseInt(env.SMTP_PORT || '587', 10);
  const secureExplicit = env.SMTP_SECURE?.toLowerCase();
  const smtpSecure =
    secureExplicit === 'true' ? true : secureExplicit === 'false' ? false : port === 465;

  const prefRaw = (env.MAIL_PROVIDER || 'auto').trim().toLowerCase();
  const preferredProvider: MailerConfig['preferredProvider'] =
    prefRaw === 'smtp' ? 'SMTP' : prefRaw === 'resend' ? 'RESEND' : 'AUTO';

  const smtpUser = env.SMTP_USER?.trim() || undefined;
  const emailFrom = env.EMAIL_FROM?.trim() || 'Rota Scheduling <no-reply@rota.local>';
  // Avoid sending from Resend's sandbox domain when authenticating over external SMTP
  const smtpFromExplicit = env.SMTP_FROM?.trim();
  const smtpFrom = smtpFromExplicit
    ? smtpFromExplicit
    : emailFrom.includes('onboarding@resend.dev') && smtpUser?.includes('@')
      ? `Rota Scheduling <${smtpUser}>`
      : emailFrom;

  return {
    preferredProvider,
    resendApiKey: env.RESEND_API_KEY?.trim() || undefined,
    smtpHost: env.SMTP_HOST?.trim() || undefined,
    smtpPort: Number.isFinite(port) ? port : 587,
    smtpSecure,
    smtpUser,
    smtpPass: env.SMTP_PASS?.trim() || undefined,
    from: emailFrom,
    smtpFrom,
  };
}

export function resolveMailProvider(env: NodeJS.ProcessEnv = process.env): MailProviderType {
  // Never hit external Resend/SMTP servers implicitly from process.env during Vitest runs
  if (env === process.env && (env.VITEST || env.NODE_ENV === 'test')) {
    return 'DEV_PREVIEW';
  }
  const cfg = readMailerConfig(env);
  if (cfg.preferredProvider === 'SMTP') {
    if (cfg.smtpHost) return 'SMTP';
    if (cfg.resendApiKey) return 'RESEND';
    return 'DEV_PREVIEW';
  }
  if (cfg.preferredProvider === 'RESEND') {
    if (cfg.resendApiKey) return 'RESEND';
    if (cfg.smtpHost) return 'SMTP';
    return 'DEV_PREVIEW';
  }
  if (cfg.resendApiKey) return 'RESEND';
  if (cfg.smtpHost) return 'SMTP';
  return 'DEV_PREVIEW';
}

export function getMailDiagnostics(env: NodeJS.ProcessEnv = process.env) {
  const cfg = readMailerConfig(env);
  const provider = resolveMailProvider(env);
  return {
    provider,
    preferredProvider: cfg.preferredProvider,
    smtpConfigured: Boolean(cfg.smtpHost),
    resendConfigured: Boolean(cfg.resendApiKey),
    smtpHost: cfg.smtpHost || null,
    smtpPort: cfg.smtpPort,
    smtpSecure: cfg.smtpSecure,
    from: provider === 'SMTP' ? cfg.smtpFrom : cfg.from,
  };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatGreetingFirstName(fullName?: string): string {
  if (!fullName) return '';
  const parts = fullName
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return '';
  // Skip leading honorifics (e.g. Mr., Ms., Dr., Prof.) when followed by a name
  const honorificRe = /^(mr|mrs|ms|miss|dr|mx|prof)\.?$/i;
  if (parts.length > 1 && honorificRe.test(parts[0])) {
    return parts[1];
  }
  return parts[0];
}

interface EmailDetailRow {
  label: string;
  value: string;
}

interface EmailStepRow {
  step: string;
  title: string;
  description: string;
}

function renderEmailShell(params: {
  preheader: string;
  categoryLabel?: string;
  title: string;
  bodyHtml: string;
  ctaLabel: string;
  ctaUrl: string;
  ctaTone?: 'primary' | 'danger';
  codeBoxLabel?: string;
  codeBox?: string;
  stepRows?: EmailStepRow[];
  detailRows?: EmailDetailRow[];
  footerNote?: string;
}): string {
  const safeUrl = escapeHtml(params.ctaUrl);
  const ctaBg = params.ctaTone === 'danger' ? '#DC2626' : '#2563EB';
  const preheaderSpacer = '&nbsp;&zwnj;'.repeat(32);

  const stepsHtml = params.stepRows?.length
    ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:20px 0 8px 0;background-color:#F8FAFC;border:1px solid #E2E8F0;border-radius:12px;">
        ${params.stepRows
      .map(
        (row, idx) => `<tr>
              <td style="padding:${idx === 0 ? '16px 16px 10px 16px' : idx === params.stepRows!.length - 1 ? '10px 16px 16px 16px' : '10px 16px'};${idx > 0 ? 'border-top:1px solid #E2E8F0;' : ''}">
                <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                  <tr>
                    <td width="32" valign="top" style="padding-top:2px;">
                      <div style="width:24px;height:24px;line-height:24px;border-radius:12px;background-color:#2563EB;color:#FFFFFF;font-size:12px;font-weight:700;text-align:center;">${escapeHtml(row.step)}</div>
                    </td>
                    <td valign="top" style="padding-left:10px;">
                      <div style="font-size:15px;font-weight:700;line-height:21px;color:#0F172A;">${escapeHtml(row.title)}</div>
                      <div style="font-size:14px;line-height:20px;color:#475569;margin-top:2px;">${escapeHtml(row.description)}</div>
                    </td>
                  </tr>
                </table>
              </td>
            </tr>`
      )
      .join('')}
      </table>`
    : '';

  const detailsHtml = params.detailRows?.length
    ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:20px 0 8px 0;background-color:#F8FAFC;border:1px solid #E2E8F0;border-radius:12px;">
        ${params.detailRows
      .map(
        (row, idx) => `<tr>
              <td width="110" valign="top" style="padding:12px 14px;${idx > 0 ? 'border-top:1px solid #E2E8F0;' : ''}font-size:13px;font-weight:600;color:#64748B;">${escapeHtml(row.label)}</td>
              <td valign="top" style="padding:12px 14px;${idx > 0 ? 'border-top:1px solid #E2E8F0;' : ''}font-size:14px;font-weight:500;color:#0F172A;word-break:break-word;">${escapeHtml(row.value)}</td>
            </tr>`
      )
      .join('')}
      </table>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta name="x-apple-disable-message-reformatting" />
  <title>${escapeHtml(params.title)}</title>
</head>
<body style="margin:0;padding:0;background-color:#F1F5F9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0F172A;-webkit-font-smoothing:antialiased;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${escapeHtml(params.preheader)}${preheaderSpacer}</div>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#F1F5F9;padding:32px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:580px;background-color:#FFFFFF;border:1px solid #E2E8F0;border-top:4px solid #2563EB;border-radius:14px;overflow:hidden;">
          <tr>
            <td style="padding:20px 28px;border-bottom:1px solid #E2E8F0;background-color:#FFFFFF;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                <tr>
                  <td valign="middle">
                    <table role="presentation" cellspacing="0" cellpadding="0">
                      <tr>
                        <td width="28" height="28" align="center" valign="middle" style="background-color:#2563EB;border-radius:8px;color:#FFFFFF;font-size:14px;font-weight:800;">R</td>
                        <td style="padding-left:10px;font-size:16px;font-weight:800;letter-spacing:1.6px;color:#0F172A;">ROTA</td>
                      </tr>
                    </table>
                  </td>
                  ${params.categoryLabel
      ? `<td align="right" valign="middle"><span style="display:inline-block;padding:4px 10px;border-radius:999px;background-color:#EFF6FF;color:#1D4ED8;font-size:11px;font-weight:700;letter-spacing:0.4px;">${escapeHtml(params.categoryLabel)}</span></td>`
      : ''
    }
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:28px 28px 24px 28px;background-color:#FFFFFF;">
              <h1 style="margin:0 0 14px 0;font-size:22px;font-weight:700;line-height:1.3;color:#0F172A;">${escapeHtml(params.title)}</h1>
              <div style="font-size:16px;line-height:1.6;color:#334155;">${params.bodyHtml}</div>
              ${params.codeBox
      ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:22px 0;">
                      <tr>
                        <td style="padding:18px 16px;background-color:#F8FAFC;border:1px solid #CBD5E1;border-radius:12px;text-align:center;">
                          <div style="font-size:11px;font-weight:700;color:#475569;letter-spacing:0.8px;text-transform:uppercase;margin-bottom:6px;">${escapeHtml(params.codeBoxLabel || 'Verification code')}</div>
                          <div style="font-size:30px;font-weight:800;letter-spacing:6px;color:#1D4ED8;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;">${escapeHtml(params.codeBox)}</div>
                        </td>
                      </tr>
                    </table>`
      : ''
    }
              ${stepsHtml}
              ${detailsHtml}
              <table role="presentation" cellspacing="0" cellpadding="0" style="margin:24px 0 18px 0;">
                <tr>
                  <td align="center" bgcolor="${ctaBg}" style="border-radius:10px;background-color:${ctaBg};">
                    <a href="${safeUrl}" target="_blank" style="display:inline-block;padding:14px 26px;font-size:15px;font-weight:700;color:#FFFFFF;text-decoration:none;border-radius:10px;line-height:1.2;">${escapeHtml(params.ctaLabel)}</a>
                  </td>
                </tr>
              </table>
              <p style="margin:0;font-size:13px;line-height:1.5;color:#64748B;word-break:break-all;">
                Button not working? Copy and paste this link into your browser:<br/>
                <a href="${safeUrl}" style="color:#2563EB;text-decoration:underline;">${safeUrl}</a>
              </p>
            </td>
          </tr>
          <tr>
            <td style="padding:18px 28px;background-color:#F8FAFC;border-top:1px solid #E2E8F0;">
              <p style="margin:0;font-size:12px;line-height:1.55;color:#64748B;">${escapeHtml(params.footerNote || 'Sent by Rota Workforce Scheduling. You received this service email because of activity on your account.')}</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

export async function sendTransactionalEmail(
  input: SendMailInput,
  env: NodeJS.ProcessEnv = process.env
): Promise<SendMailResult> {
  const cfg = readMailerConfig(env);
  const provider = resolveMailProvider(env);

  if (provider === 'RESEND' && cfg.resendApiKey) {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.resendApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: cfg.from,
        to: [input.to],
        subject: input.subject,
        html: input.html,
        text: input.text,
      }),
    });

    if (!response.ok) {
      const errBody = await response.text().catch(() => '');
      // Graceful fallback to SMTP if configured when Resend fails
      if (cfg.smtpHost) {
        return sendViaSmtp(cfg, input);
      }
      throw new Error(`Resend delivery failed (${response.status}): ${errBody}`);
    }

    const data = (await response.json().catch(() => ({}))) as { id?: string };
    return {
      success: true,
      provider: 'RESEND',
      messageId: data.id,
      previewOnly: false,
    };
  }

  if (provider === 'SMTP' && cfg.smtpHost) {
    return sendViaSmtp(cfg, input);
  }

  // Dev Preview Fallback (no credentials set locally)
  console.log(
    `\n[MAILER DEV PREVIEW]\nTo: ${input.to}\nSubject: ${input.subject}\n${input.text}\n`
  );
  return {
    success: true,
    provider: 'DEV_PREVIEW',
    messageId: `dev_${Date.now()}`,
    previewOnly: true,
  };
}

async function sendViaSmtp(cfg: MailerConfig, input: SendMailInput): Promise<SendMailResult> {
  const transporter = nodemailer.createTransport({
    host: cfg.smtpHost,
    port: cfg.smtpPort,
    secure: cfg.smtpSecure,
    auth:
      cfg.smtpUser && cfg.smtpPass
        ? { user: cfg.smtpUser, pass: cfg.smtpPass }
        : undefined,
  });

  const info = await transporter.sendMail({
    from: cfg.smtpFrom,
    to: input.to,
    subject: input.subject,
    html: input.html,
    text: input.text,
  });

  return {
    success: true,
    provider: 'SMTP',
    messageId: info.messageId,
    previewOnly: false,
  };
}

export async function verifySmtpConnection(
  env: NodeJS.ProcessEnv = process.env
): Promise<{ ok: boolean; host: string | null; port: number; from: string; error?: string }> {
  const cfg = readMailerConfig(env);
  if (!cfg.smtpHost) {
    return {
      ok: false,
      host: null,
      port: cfg.smtpPort,
      from: cfg.smtpFrom,
      error: 'SMTP_HOST is not configured in server/.env.',
    };
  }
  const transporter = nodemailer.createTransport({
    host: cfg.smtpHost,
    port: cfg.smtpPort,
    secure: cfg.smtpSecure,
    auth:
      cfg.smtpUser && cfg.smtpPass
        ? { user: cfg.smtpUser, pass: cfg.smtpPass }
        : undefined,
  });
  try {
    if (typeof transporter.verify === 'function') {
      await transporter.verify();
    }
    return {
      ok: true,
      host: cfg.smtpHost,
      port: cfg.smtpPort,
      from: cfg.smtpFrom,
    };
  } catch (err: any) {
    return {
      ok: false,
      host: cfg.smtpHost,
      port: cfg.smtpPort,
      from: cfg.smtpFrom,
      error: err?.message || 'SMTP verification failed.',
    };
  }
}

export async function sendMagicLinkEmail(params: {
  to: string;
  openUrl: string;
  otpCode: string;
  expiresMinutes?: number;
}): Promise<SendMailResult> {
  const mins = params.expiresMinutes ?? 15;
  const html = renderEmailShell({
    preheader: `Your Rota sign-in code is ${params.otpCode} (valid for ${mins} minutes).`,
    title: 'Sign in to your Rota schedule',
    bodyHtml: `Tap the button below to sign in instantly, or enter the 6-digit verification code in the Rota app. This link and code expire in <strong>${mins} minutes</strong> and can only be used once.`,
    ctaLabel: 'Sign In to Rota',
    ctaUrl: params.openUrl,
    codeBox: params.otpCode,
    footerNote: 'If you did not request this login link, you can safely ignore this email.',
  });

  const text = `Sign in to Rota\n\n6-Digit Code: ${params.otpCode} (expires in ${mins} minutes)\nSign-In Link: ${params.openUrl}`;

  return sendTransactionalEmail({
    to: params.to,
    subject: `${params.otpCode} is your Rota sign-in code`,
    html,
    text,
  });
}

export async function sendTeamInviteEmail(params: {
  to: string;
  inviteeName?: string;
  companyName: string;
  role: 'MANAGER' | 'STAFF';
  skillArea?: string;
  inviteUrl: string;
  inviteCode: string;
}): Promise<SendMailResult> {
  const greetingName = params.inviteeName ? escapeHtml(params.inviteeName) : 'there';
  const safeCompany = escapeHtml(params.companyName);
  const safeRole = escapeHtml(params.role);
  const skillText = params.skillArea ? ` (${escapeHtml(params.skillArea)})` : '';

  const html = renderEmailShell({
    preheader: `${params.companyName} invited you to join their shift schedule on Rota.`,
    title: `You're invited to ${params.companyName}`,
    bodyHtml: `Hi ${greetingName},<br/><br/><strong>${safeCompany}</strong> registered your profile as <strong>${safeRole}${skillText}</strong> on Rota. Tap below to set your password and view your shifts immediately - no form retyping needed.`,
    ctaLabel: 'Accept Invite & View Schedule',
    ctaUrl: params.inviteUrl,
    codeBox: params.inviteCode,
    footerNote: 'Your personal invite link expires in 7 days.',
  });

  const text = `${params.companyName} invited you to Rota as ${params.role}.\n\nAccept Invite: ${params.inviteUrl}\nCompany Code: ${params.inviteCode}`;

  return sendTransactionalEmail({
    to: params.to,
    subject: `${params.companyName} invited you to join their schedule on Rota`,
    html,
    text,
  });
}

export async function sendEmailVerificationMail(params: {
  to: string;
  otpCode: string;
  expiresMinutes?: number;
}): Promise<SendMailResult> {
  const expiresMinutes = params.expiresMinutes ?? 30;
  const appBase = process.env.ROTA_PUBLIC_URL || 'https://app.rota.work';
  const html = renderEmailShell({
    preheader: `Your Rota verification code is ${params.otpCode}. Valid for ${expiresMinutes} minutes.`,
    categoryLabel: 'Email Verification',
    title: 'Confirm your email address',
    bodyHtml: `Enter this 6-digit code in Rota to confirm your email address and unlock team invitations and account recovery. The code expires in <strong>${expiresMinutes} minutes</strong>.`,
    codeBoxLabel: '6-digit verification code',
    codeBox: params.otpCode,
    ctaLabel: 'Return to Rota',
    ctaUrl: appBase,
    footerNote: `If you did not create a Rota account, you can safely ignore this email.`,
  });

  const text = `Confirm your email address\n\nVerification code: ${params.otpCode} (expires in ${expiresMinutes} minutes).\n\nEnter this code in Rota to confirm your email and enable team invitations and account recovery.\nOpen Rota: ${appBase}`;

  return sendTransactionalEmail({
    to: params.to,
    subject: `${params.otpCode} is your Rota verification code`,
    html,
    text,
  });
}

export async function sendWelcomeEmail(params: {
  to: string;
  name: string;
  orgName?: string;
  role: 'OWNER' | 'MANAGER' | 'STAFF';
  trialDays?: number;
  trialSeats?: number;
}): Promise<SendMailResult> {
  const appBase = process.env.ROTA_PUBLIC_URL || 'https://app.rota.work';
  const firstName = formatGreetingFirstName(params.name) || 'there';
  const safeFirstName = escapeHtml(firstName);
  const safeOrg = params.orgName ? escapeHtml(params.orgName) : 'your organization';
  const isOwner = params.role === 'OWNER' || params.role === 'MANAGER';

  const trialSummary =
    isOwner && params.trialDays && params.trialSeats
      ? `Your <strong>${params.trialDays}-day free trial</strong> (${params.trialSeats} seats included) is active for <strong>${safeOrg}</strong>.`
      : `Your workspace on <strong>${safeOrg}</strong> is ready.`;

  const bodyHtml = isOwner
    ? `Hi ${safeFirstName},<br/><br/>Welcome to Rota. ${trialSummary} Plan shifts clearly, spot scheduling overlaps before publishing, and keep every department aligned from any device.`
    : `Hi ${safeFirstName},<br/><br/>Welcome to Rota. ${trialSummary} View upcoming shifts in real time, set your weekly availability, and manage shift swaps directly in the app.`;

  const stepRows: EmailStepRow[] = isOwner
    ? [
      {
        step: '1',
        title: 'Set up your departments',
        description: 'Create the departments you manage and name them your way.',
      },
      {
        step: '2',
        title: 'Invite your team',
        description: 'Send invitations by email or share your organization code — team members always join free.',
      },
      {
        step: '3',
        title: 'Publish your schedule',
        description: 'Automatic conflict checks catch overlaps early, and everyone receives instant mobile updates.',
      },
    ]
    : [
      {
        step: '1',
        title: 'Connect your organization',
        description: 'Accept your invite link or enter the organization code from your manager.',
      },
      {
        step: '2',
        title: 'Set your availability',
        description: 'Keep your preferred work windows up to date so schedules fit your week.',
      },
      {
        step: '3',
        title: 'Stay in sync cleanly',
        description: 'Receive live shift reminders and handle swaps in one place with fewer back-and-forth messages.',
      },
    ];

  const html = renderEmailShell({
    preheader: isOwner
      ? 'Your workspace is ready — set up departments, invite your team, and publish your first schedule.'
      : 'Your schedule portal is ready — view shifts, set availability, and swap cleanly.',
    categoryLabel: 'Welcome',
    title: isOwner ? "You're in — let's launch your schedule" : 'Welcome to Rota',
    bodyHtml,
    stepRows,
    ctaLabel: isOwner ? 'Set Up Your Schedule' : 'View My Schedule',
    ctaUrl: appBase,
    footerNote: 'Confirm your email from Home or Profile whenever you are ready to send team invitations.',
  });

  const text = isOwner
    ? `Hi ${firstName},\n\nWelcome to Rota. ${params.orgName ? `Your workspace (${params.orgName}) is ready.` : 'Your workspace is ready.'}\n\n1. Set up your departments\n2. Invite your team (team members always join free)\n3. Publish your schedule with automatic overlap detection\n\nOpen Rota: ${appBase}`
    : `Hi ${firstName},\n\nWelcome to Rota. View upcoming shifts, set availability, and manage swaps cleanly in one place.\n\nOpen Rota: ${appBase}`;

  return sendTransactionalEmail({
    to: params.to,
    subject: `Welcome to Rota, ${firstName}`,
    html,
    text,
  });
}

export async function sendEmailVerifiedConfirmationEmail(params: {
  to: string;
  name?: string;
}): Promise<SendMailResult> {
  const appBase = process.env.ROTA_PUBLIC_URL || 'https://app.rota.work';
  const firstName = formatGreetingFirstName(params.name);
  const greeting = firstName ? `Hi ${escapeHtml(firstName)},` : 'Hello,';

  const html = renderEmailShell({
    preheader: 'Your email address is verified and your account is ready.',
    categoryLabel: 'Verified',
    title: 'Your email is verified',
    bodyHtml: `${greeting}<br/><br/>We confirmed <strong>${escapeHtml(params.to)}</strong> for your Rota account. Team invitations, workspace controls, and security alerts are now fully active.`,
    detailRows: [
      { label: 'Verified email', value: params.to },
      { label: 'Status', value: 'Active & confirmed' },
    ],
    ctaLabel: 'Open Rota Account',
    ctaUrl: appBase,
    footerNote: 'If you did not verify this email address, change your password right away from Profile & Account Security.',
  });

  const text = `Your email (${params.to}) is verified on Rota. Team invitations, workspace controls, and account security alerts are now enabled.\n\nOpen Rota: ${appBase}`;

  return sendTransactionalEmail({
    to: params.to,
    subject: 'Your Rota email is verified',
    html,
    text,
  });
}

export async function sendSecurityAlertEmail(params: {
  to: string;
  name?: string;
  actionTitle: string;
  details: string;
  secureAccountUrl: string;
  occurredAtIso?: string;
}): Promise<SendMailResult> {
  const firstName = formatGreetingFirstName(params.name);
  const greetingName = firstName ? `Hi ${escapeHtml(firstName)},` : 'Hello,';
  const occurredAt = params.occurredAtIso || new Date().toUTCString();

  const html = renderEmailShell({
    preheader: `Security notice: ${params.actionTitle} on your Rota account.`,
    categoryLabel: 'Security Alert',
    title: params.actionTitle,
    bodyHtml: `${greetingName}<br/><br/>We are notifying you of a recent change on your Rota account. If this was you, no further action is needed.<br/><br/>If you do not recognize this activity, secure your account immediately using the button below.`,
    detailRows: [
      { label: 'Action', value: params.actionTitle },
      { label: 'Details', value: params.details },
      { label: 'Time (UTC)', value: occurredAt },
    ],
    ctaLabel: "This wasn't me — Secure account",
    ctaUrl: params.secureAccountUrl,
    ctaTone: 'danger',
    footerNote: 'Selecting the button above immediately signs out all active sessions and starts password recovery.',
  });

  const text = `Security notice on your Rota account\n\nAction: ${params.actionTitle}\nDetails: ${params.details}\nTime: ${occurredAt}\n\nIf this wasn't you, secure your account immediately: ${params.secureAccountUrl}`;

  return sendTransactionalEmail({
    to: params.to,
    subject: `Security alert: ${params.actionTitle}`,
    html,
    text,
  });
}
