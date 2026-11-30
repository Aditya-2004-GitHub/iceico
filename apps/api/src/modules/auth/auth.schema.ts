import { z } from 'zod';

const passwordSchema = z
  .string()
  .min(8, 'Password must be at least 8 characters long')
  .max(128, 'Password must not exceed 128 characters');

export const registerSchema = z.object({
  email: z.string().email('Valid email address is required').max(255),
  password: passwordSchema,
  name: z.string().trim().min(2, 'Name must be at least 2 characters').max(160),
});

export const loginSchema = z.object({
  email: z.string().email('Valid email address is required').max(255),
  password: z.string().min(1, 'Password is required').max(128),
});

export const verifyEmailSchema = z.object({
  token: z.string().min(16, 'Invalid verification token').max(255),
});

export const resendVerificationSchema = z.object({
  email: z.string().email('Valid email address is required').max(255),
});

export const forgotPasswordSchema = z.object({
  email: z.string().email('Valid email address is required').max(255),
});

export const resetPasswordSchema = z.object({
  token: z.string().min(16, 'Invalid reset token').max(255),
  password: passwordSchema,
});

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required').max(128),
  newPassword: passwordSchema,
});

export type RegisterDto = z.infer<typeof registerSchema>;
export type LoginDto = z.infer<typeof loginSchema>;
export type VerifyEmailDto = z.infer<typeof verifyEmailSchema>;
export type ResendVerificationDto = z.infer<typeof resendVerificationSchema>;
export type ForgotPasswordDto = z.infer<typeof forgotPasswordSchema>;
export type ResetPasswordDto = z.infer<typeof resetPasswordSchema>;
export type ChangePasswordDto = z.infer<typeof changePasswordSchema>;
