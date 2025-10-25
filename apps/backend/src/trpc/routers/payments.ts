import { router, protectedProcedure, publicProcedure } from '../trpc';
import { z } from 'zod';
import { randomUUID } from 'crypto';
import { db } from '../../db/db_index';
import {
  doctorAvailabilityTable,
  doctorInfoTable,
  paymentInfoTable,
  tokenInfoTable,
} from '../../db/schema';
import { eq, and } from 'drizzle-orm';
import paymentService from '../../lib/payment-service';
import { ApiError } from '../../lib/api-error';
import {
  phonePeClientId,
  phonePeClientVersion,
  phonePeMerchantId,
} from '../../lib/env-exporter';

export const paymentsRouter = router({
  initiateTokenPayment: protectedProcedure
    .input(
      z.object({
        doctorId: z.number(),
        date: z.string(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const { doctorId, date } = input;
      const userId = ctx.user?.userId;

      if (!userId) {
        throw new ApiError('User not authenticated', 401);
      }

      const doctorRows = await db
        .select()
        .from(doctorInfoTable)
        .where(eq(doctorInfoTable.userId, doctorId));

      if (!doctorRows.length) {
        throw new ApiError('Doctor not found', 404);
      }

      const consultationFee = doctorRows[0].consultationFee;
      const merchantOrderId = randomUUID();
      const redirectUrl = 'https://your-app.com/payment-redirect';

      const paymentResp = await paymentService.createPaymentOrder(
        Number(consultationFee),
        merchantOrderId,
        redirectUrl,
        String(userId),
        String(doctorId),
        date
      );

      await db.insert(paymentInfoTable).values({
        status: 'initiated',
        gateway: 'PhonePe',
        orderId: paymentResp.orderId,
        token: paymentResp.token,
        merchantOrderId,
        payload: { userId, doctorId, date },
      });

      return paymentResp;
    }),

  checkStatus: publicProcedure
    .input(
      z.object({
        paymentId: z.string(),
      })
    )
    .query(async ({ input }) => {
      const { paymentId } = input;
      try {
        return await paymentService.checkOrderStatus(paymentId);
      } catch (error) {
        throw new ApiError('Failed to check payment status', 500);
      }
    }),

  markPaymentSuccess: publicProcedure
    .input(
      z.object({
        paymentId: z.string(),
      })
    )
    .mutation(async ({ input }) => {
      const { paymentId } = input;

      const paymentInfo = await db
        .select()
        .from(paymentInfoTable)
        .where(eq(paymentInfoTable.merchantOrderId, paymentId));

      if (!paymentInfo.length) {
        throw new ApiError('Payment not found', 404);
      }

      const payload = paymentInfo[0].payload as {
        userId: number;
        doctorId: number;
        date: string;
      };

      await db.transaction(async (tx) => {
        const [availability] = await tx
          .select()
          .from(doctorAvailabilityTable)
          .where(
            and(
              eq(doctorAvailabilityTable.doctorId, payload.doctorId),
              eq(doctorAvailabilityTable.date, payload.date)
            )
          );

        const nextQueueNum = (availability?.filledTokenCount ?? 0) + 1;

        await tx
          .insert(tokenInfoTable)
          .values({
            doctorId: payload.doctorId,
            userId: payload.userId,
            tokenDate: payload.date,
            queueNum: nextQueueNum,
            createdAt: new Date().toISOString(),
            paymentId: paymentInfo[0].id,
          })
          .returning();

        await tx
          .update(doctorAvailabilityTable)
          .set({ filledTokenCount: nextQueueNum })
          .where(
            and(
              eq(doctorAvailabilityTable.doctorId, payload.doctorId),
              eq(doctorAvailabilityTable.date, payload.date)
            )
          );
      });

      return { message: 'Payment marked as success', paymentId, payload };
    }),

  markPaymentFailure: publicProcedure
    .input(
      z.object({
        paymentId: z.string(),
      })
    )
    .mutation(async ({ input }) => {
      const { paymentId } = input;

      await db
        .update(paymentInfoTable)
        .set({ status: 'failure' })
        .where(eq(paymentInfoTable.merchantOrderId, paymentId));

      return { message: 'Payment marked as failure', paymentId };
    }),

  getPhonepeCreds: publicProcedure.query(async () => {
    try {
      return {
        clientId: phonePeClientId,
        clientVersion: phonePeClientVersion,
        merchantId: phonePeMerchantId,
      };
    } catch (error) {
      throw new ApiError('Failed to fetch PhonePe credentials', 500);
    }
  }),
});
