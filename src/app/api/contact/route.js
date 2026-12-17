import { NextResponse } from 'next/server';
import connectToDatabase from '@/lib/mongoose';
import mongoose from 'mongoose';
import MLMSettings from '@/models/MLMSettings';
import { sendEmail } from '@/lib/emailService';
import {
  getClientIp,
  checkRateLimit,
  isValidSubmissionTiming,
  isSpamContent,
} from '@/lib/antiSpam';

// Simple Contact Message Schema
const ContactMessageSchema = new mongoose.Schema(
  {
    name: { type: String, required: true },
    email: { type: String, required: true },
    phone: { type: String, default: '' },
    subject: { type: String, default: 'General Inquiry' },
    message: { type: String, required: true },
    status: { type: String, enum: ['new', 'read', 'responded'], default: 'new' },
    ip: { type: String, default: '' },
  },
  { timestamps: true }
);

const ContactMessage = mongoose.models.ContactMessage || mongoose.model('ContactMessage', ContactMessageSchema);

/**
 * Public GET: Returns configured contact email and phone
 */
export async function GET() {
  try {
    await connectToDatabase();
    const settings = await MLMSettings.findOne({ settingKey: 'default_mlm_config' }).lean();
    return NextResponse.json({
      success: true,
      contactEmail: settings?.contactEmail || 'caffeloja77@gmail.com',
      supportPhone: settings?.supportPhone || '(+1) 504 327 9670',
    });
  } catch {
    return NextResponse.json({
      success: true,
      contactEmail: 'caffeloja77@gmail.com',
      supportPhone: '(+1) 504 327 9670',
    });
  }
}

/**
 * POST: Handles contact form submissions with multi-layer bot & spam defenses
 */
export async function POST(request) {
  try {
    const clientIp = getClientIp(request);
    const body = await request.json();
    const {
      name,
      email,
      phone,
      subject,
      message,
      website,
      company,
      _formTime,
      securityNum1,
      securityNum2,
      securityAnswer,
    } = body;

    // --- DEFENSE LAYER 1: Honeypot Trap ---
    // Bots scan input tags and autofill hidden dummy fields. Real humans never see or fill them.
    if (website || company) {
      console.warn(`[Anti-Spam] Bot caught by honeypot from IP: ${clientIp}`);
      // Return 200 mock success so the bot script believes it delivered and does not adapt
      return NextResponse.json({
        success: true,
        message: 'Thank you for contacting Caffeloja! Our team has received your message and will respond shortly.',
      });
    }

    // --- DEFENSE LAYER 2: IP & Email Rate Limiting ---
    // Limit IP to 3 contact submissions per 10 minutes
    if (!checkRateLimit(`contact_ip_${clientIp}`, 3, 600000)) {
      return NextResponse.json(
        {
          success: false,
          message: 'Too many messages submitted from your connection. Please wait 10 minutes before submitting again.',
        },
        { status: 429 }
      );
    }

    // Limit individual email address to 3 submissions per hour
    if (email && !checkRateLimit(`contact_email_${email.trim().toLowerCase()}`, 3, 3600000)) {
      return NextResponse.json(
        {
          success: false,
          message: 'You have submitted multiple inquiries recently. Our team will review them shortly.',
        },
        { status: 429 }
      );
    }

    // --- DEFENSE LAYER 3: Submission Timing Check ---
    // Humans take at least 2.5 seconds to fill out name, email, subject, message.
    if (_formTime && !isValidSubmissionTiming(_formTime, 2.5)) {
      console.warn(`[Anti-Spam] Submission too rapid (${Date.now() - Number(_formTime)}ms) from IP: ${clientIp}`);
      return NextResponse.json({
        success: true,
        message: 'Thank you for contacting Caffeloja! Our team has received your message and will respond shortly.',
      });
    }

    // --- DEFENSE LAYER 4: Human Math Verification Check ---
    if (securityNum1 !== undefined && securityNum2 !== undefined) {
      const expected = Number(securityNum1) + Number(securityNum2);
      if (Number(securityAnswer) !== expected) {
        return NextResponse.json(
          {
            success: false,
            message: 'Security verification failed. Please enter the correct answer to the math check.',
          },
          { status: 400 }
        );
      }
    }

    // --- DEFENSE LAYER 5: Required Fields & Format Sanitization ---
    if (!name || !email || !message) {
      return NextResponse.json(
        { success: false, message: 'Name, email, and message are required fields.' },
        { status: 400 }
      );
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[a-zA-Z]{2,}$/;
    if (!emailRegex.test(email.trim())) {
      return NextResponse.json(
        { success: false, message: 'Please provide a valid email address.' },
        { status: 400 }
      );
    }

    // --- DEFENSE LAYER 6: Content Heuristics & Pattern Spam Filtering ---
    const spamCheck = isSpamContent({ name, email, subject, message });
    if (spamCheck.isSpam) {
      console.warn(`[Anti-Spam] Message flagged as spam (${spamCheck.reason}) from ${email} / IP: ${clientIp}`);
      // Drop silently with fake success so spam distributors do not modify payloads
      return NextResponse.json({
        success: true,
        message: 'Thank you for contacting Caffeloja! Our team has received your message and will respond shortly.',
      });
    }

    await connectToDatabase();

    // 1. Save genuine submission to MongoDB
    const contactDoc = await ContactMessage.create({
      name: name.trim(),
      email: email.trim().toLowerCase(),
      phone: phone ? phone.trim() : '',
      subject: subject ? subject.trim() : 'General Inquiry',
      message: message.trim(),
      ip: clientIp,
    });

    // 2. Fetch admin contact email from settings
    const settings = await MLMSettings.findOne({ settingKey: 'default_mlm_config' }).lean();
    const adminContactEmail =
      (settings?.contactEmail || settings?.dropshipSettings?.notifyAdminEmail || 'caffeloja77@gmail.com')
        .trim()
        .toLowerCase();

    const escapeHtml = (str) =>
      String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

    const safeName = escapeHtml(name.trim());
    const safeEmail = escapeHtml(email.trim().toLowerCase());
    const safePhone = escapeHtml(phone ? phone.trim() : '');
    const safeSubject = escapeHtml(subject ? subject.trim() : 'General Inquiry');
    const safeMessage = escapeHtml(message.trim());

    // 3. Dispatch email notification to admin contact address
    const adminSubject = `[Caffeloja Contact] New Inquiry from ${name.trim()}: ${subject ? subject.trim() : 'General Inquiry'}`;
    const adminNotificationHtml = `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #0d0907; color: #f5ebe1; padding: 30px 15px;">
        <table width="100%" cellpadding="0" cellspacing="0" style="max-width: 600px; margin: 0 auto; background: #17100b; border: 1px solid rgba(197, 157, 95, 0.25); border-radius: 16px; padding: 28px 24px;">
          <tr>
            <td>
              <h2 style="color: #d4a373; font-family: Georgia, serif; margin-top: 0; margin-bottom: 6px;">New Contact Inquiry</h2>
              <p style="color: #a89a8c; font-size: 13px; margin: 0 0 20px;">Submitted from Caffeloja.com Contact Page</p>
              
              <table width="100%" cellpadding="8" cellspacing="0" style="background: rgba(255,255,255,0.03); border-radius: 8px; margin-bottom: 20px; font-size: 14px;">
                <tr>
                  <td width="100" style="color: #d4a373; font-weight: bold;">Customer:</td>
                  <td style="color: #fff;">${safeName}</td>
                </tr>
                <tr>
                  <td style="color: #d4a373; font-weight: bold;">Email:</td>
                  <td><a href="mailto:${safeEmail}" style="color: #f59e0b; text-decoration: none;">${safeEmail}</a></td>
                </tr>
                <tr>
                  <td style="color: #d4a373; font-weight: bold;">Phone:</td>
                  <td style="color: #fff;">${safePhone || 'Not provided'}</td>
                </tr>
                <tr>
                  <td style="color: #d4a373; font-weight: bold;">Subject:</td>
                  <td style="color: #fff;">${safeSubject}</td>
                </tr>
              </table>

              <div style="background: #110c08; border-left: 3px solid #d4a373; padding: 16px; border-radius: 6px; margin-bottom: 24px;">
                <p style="color: #e5d7ca; font-size: 14px; line-height: 1.7; margin: 0; white-space: pre-wrap;">${safeMessage}</p>
              </div>

              <div style="text-align: center;">
                <a href="mailto:${safeEmail}?subject=Re: ${encodeURIComponent(subject || 'Caffeloja Inquiry')}" style="display: inline-block; background: #d4a373; color: #0d0907; padding: 12px 24px; border-radius: 8px; font-weight: bold; text-decoration: none; font-size: 14px;">
                  Reply Directly to ${safeName}
                </a>
              </div>
            </td>
          </tr>
        </table>
      </div>
    `;

    try {
      await sendEmail({
        to: adminContactEmail,
        subject: adminSubject,
        html: adminNotificationHtml,
        text: `New Contact Inquiry from ${name} (${email}):\n\nSubject: ${subject || 'General Inquiry'}\nPhone: ${phone || 'N/A'}\n\nMessage:\n${message}`,
      });
    } catch (e) {
      console.error('[Contact Form] Failed to email admin:', e);
    }

    // 4. Send customer auto-reply acknowledgement
    const customerAckHtml = `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #0d0907; color: #f5ebe1; padding: 30px 15px;">
        <table width="100%" cellpadding="0" cellspacing="0" style="max-width: 580px; margin: 0 auto; background: #17100b; border: 1px solid rgba(197, 157, 95, 0.25); border-radius: 16px; padding: 32px 24px; text-align: center;">
          <tr>
            <td>
              <h1 style="color: #d4a373; font-family: Georgia, serif; font-size: 24px; margin: 0 0 6px;">CAFFELOJA</h1>
              <p style="color: #a89a8c; font-size: 12px; text-transform: uppercase; letter-spacing: 2px; margin: 0 0 24px;">Customer Care</p>
              
              <h2 style="font-size: 18px; color: #fff; margin-bottom: 12px;">We've Received Your Message</h2>
              <p style="color: #cfc1b4; font-size: 14px; line-height: 1.6; margin-bottom: 20px;">
                Hi ${safeName}, thank you for reaching out to Caffeloja! Our support team has received your message regarding "<strong>${safeSubject}</strong>" and is reviewing it. We will reply to your email address (<strong>${safeEmail}</strong>) as quickly as possible.
              </p>

              <div style="background: rgba(255,255,255,0.03); border: 1px solid rgba(255,255,255,0.08); border-radius: 8px; padding: 14px; text-align: left; margin-bottom: 24px; font-size: 13px; color: #a89a8c;">
                <strong style="color: #d4a373; display: block; margin-bottom: 4px;">Your message:</strong>
                <p style="margin: 0; white-space: pre-wrap; color: #e5d7ca;">${safeMessage}</p>
              </div>

              <p style="font-size: 12px; color: #8c7e72; margin: 0;">
                Warm regards,<br />The Caffeloja Team
              </p>
            </td>
          </tr>
        </table>
      </div>
    `;

    try {
      await sendEmail({
        to: email.trim().toLowerCase(),
        subject: 'We have received your message - Caffeloja Customer Care',
        html: customerAckHtml,
        text: `Hi ${name},\n\nThank you for reaching out to Caffeloja! We have received your message regarding "${subject || 'General Inquiry'}" and will get back to you shortly.\n\nBest regards,\nThe Caffeloja Team`,
      });
    } catch (e) {
      console.error('[Contact Form] Failed to email customer confirmation:', e);
    }

    return NextResponse.json({
      success: true,
      message: 'Thank you for contacting Caffeloja! Our team has received your message and will respond shortly.',
      data: {
        id: contactDoc._id,
        name: contactDoc.name,
        email: contactDoc.email,
        subject: contactDoc.subject,
      },
    });
  } catch (error) {
    console.error('Contact message error:', error);
    return NextResponse.json(
      {
        success: false,
        message: 'Unable to deliver message at this time. Please try again shortly or contact us directly.',
        error: error.message,
      },
      { status: 500 }
    );
  }
}
