import { z } from 'zod';
import { protectedProcedure, router } from '../trpc';
import { db } from '../../db/db_index';
import {
  usersTable,
  doctorInfoTable,
  hospitalEmployeesTable,
  hospitalTable,
  doctorSpecializationsTable,
  specializationsTable,
  doctorAvailabilityTable,
  doctorSecretariesTable,
  mobileNumbersTable,
} from '../../db/schema';
import { eq, and, sql } from 'drizzle-orm';
import { ApiError } from '../../lib/api-error';
import { DESIGNATIONS } from 'src/lib/const-strings';

export const doctorRouter = router({
  getMyDoctors: protectedProcedure.query(async ({ ctx }) => {
    const userId = ctx.user?.userId;

    if (!userId) {
      throw new Error('User not authenticated');
    }

    const hospitalEmployee = await db.query.hospitalEmployeesTable.findFirst({
      where: and(
        eq(hospitalEmployeesTable.userId, userId),
        eq(hospitalEmployeesTable.designation, DESIGNATIONS.HOSPITAL_ADMIN)
      ),
    });

    if (!hospitalEmployee) {
      return [];
    }

    const doctors = await db
      .select({
        id: usersTable.id,
        name: usersTable.name,
        username: usersTable.username,
        email: usersTable.email,
        consultationFee: doctorInfoTable.consultationFee,
        dailyTokenCount: doctorInfoTable.dailyTokenCount,
        description: doctorInfoTable.description,
        hospitalName: hospitalTable.name,
      })
      .from(hospitalEmployeesTable)
      .innerJoin(usersTable, eq(hospitalEmployeesTable.userId, usersTable.id))
      .innerJoin(doctorInfoTable, eq(usersTable.id, doctorInfoTable.userId))
      .innerJoin(hospitalTable, eq(hospitalEmployeesTable.hospitalId, hospitalTable.id))
      .where(
        and(
          eq(hospitalEmployeesTable.hospitalId, hospitalEmployee.hospitalId),
          eq(hospitalEmployeesTable.designation, DESIGNATIONS.DOCTOR)
        )
      );

    return doctors;
  }),

  getUnassignedDoctors: protectedProcedure.query(async () => {
    const doctors = await db
      .select({
        id: usersTable.id,
        name: usersTable.name,
        username: usersTable.username,
        qualifications: doctorInfoTable.qualifications,
        consultationFee: doctorInfoTable.consultationFee,
        dailyTokenCount: doctorInfoTable.dailyTokenCount,
      })
      .from(usersTable)
      .innerJoin(doctorInfoTable, eq(usersTable.id, doctorInfoTable.userId))
      .where(
        sql`NOT EXISTS (
          SELECT 1
          FROM ${hospitalEmployeesTable}
          WHERE ${hospitalEmployeesTable.userId} = ${usersTable.id}
        )`
      );

    return doctors;
  }),

  getDoctorResponders: protectedProcedure
    .input(z.object({ doctorId: z.number() }))
    .query(async ({ input }) => {
      const { doctorId } = input;

      const doctor = await db.query.doctorInfoTable.findFirst({
        where: eq(doctorInfoTable.userId, doctorId),
        with: {
          user: true,
        },
      });

      if (!doctor) {
        throw new ApiError('Doctor not found', 404);
      }

      const secretaries = await db
        .select({
          id: usersTable.id,
          name: usersTable.name,
          email: usersTable.email,
          mobile: mobileNumbersTable.mobile,
          profilePicUrl: usersTable.profilePicUrl,
        })
        .from(doctorSecretariesTable)
        .innerJoin(
          usersTable,
          eq(doctorSecretariesTable.secretaryId, usersTable.id)
        )
        .leftJoin(mobileNumbersTable, eq(usersTable.mobileId, mobileNumbersTable.id))
        .where(eq(doctorSecretariesTable.doctorId, doctorId));

      return {
        doctorId,
        doctorName: doctor.user?.name ?? '',
        responders: secretaries,
        count: secretaries.length,
      };
    }),

  addDoctorsToHospital: protectedProcedure
    .input(z.object({ hospitalId: z.number(), doctorIds: z.array(z.number()) }))
    .mutation(async ({ input }) => {
      const { hospitalId, doctorIds } = input;

      const inserts = doctorIds.map(doctorId => ({
        userId: doctorId,
        hospitalId,
        designation: DESIGNATIONS.DOCTOR,
      }));

      await db.insert(hospitalEmployeesTable).values(inserts);

      return { message: 'Doctors added to hospital successfully' };
    }),

  removeDoctorFromHospital: protectedProcedure
    .input(z.object({ hospitalId: z.number(), doctorId: z.number() }))
    .mutation(async ({ input }) => {
      const { hospitalId, doctorId } = input;

      await db
        .delete(hospitalEmployeesTable)
        .where(and(
          eq(hospitalEmployeesTable.userId, doctorId),
          eq(hospitalEmployeesTable.hospitalId, hospitalId),
          eq(hospitalEmployeesTable.designation, DESIGNATIONS.DOCTOR)
        ));

      return { message: 'Doctor removed from hospital successfully' };
    }),

  getDoctorSpecializations: protectedProcedure
    .input(z.object({ doctorId: z.number() }))
    .query(async ({ input }) => {
      const { doctorId } = input;

      const specializations = await db.query.doctorSpecializationsTable.findMany({
        where: eq(doctorSpecializationsTable.doctorId, doctorId),
        with: {
          specialization: true,
        },
      });

      return specializations.map((s) => ({
        id: s.specialization.id,
        name: s.specialization.name,
        description: s.specialization.description,
      }));
    }),

  markDoctorLeave: protectedProcedure
    .input(z.object({
      doctorId: z.number(),
      startDate: z.string(),
      endDate: z.string(),
    }))
    .mutation(async ({ input }) => {
      const { doctorId, startDate, endDate } = input;

      const start = new Date(startDate);
      const end = new Date(endDate);

      if (isNaN(start.getTime()) || isNaN(end.getTime()) || end < start) {
        throw new ApiError('Invalid date range', 400);
      }

      // Generate all dates in the range
      const dates: string[] = [];
      for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
        dates.push(new Date(d).toISOString().slice(0, 10));
      }

      // Insert leave records for each date
      const records = dates.map(date => ({
        doctorId,
        date,
        isLeave: true,
        isPaused: false,
        pauseReason: null,
        totalTokenCount: 0,
        filledTokenCount: 0,
        consultationsDone: 0,
        isStopped: false,
      }));

      // Upsert: If record exists for doctor/date, update isLeave, else insert
      for (const rec of records) {
        const existing = await db
          .select()
          .from(doctorAvailabilityTable)
          .where(and(
            eq(doctorAvailabilityTable.doctorId, doctorId),
            eq(doctorAvailabilityTable.date, rec.date)
          ));

        if (existing.length > 0) {
          await db.update(doctorAvailabilityTable)
            .set({ isLeave: true })
            .where(and(
              eq(doctorAvailabilityTable.doctorId, doctorId),
              eq(doctorAvailabilityTable.date, rec.date)
            ));
        } else {
          await db.insert(doctorAvailabilityTable).values(rec);
        }
      }

      return { success: true, dates };
    }),

  getDoctorUpcomingLeaves: protectedProcedure
    .input(z.object({ doctorId: z.number() }))
    .query(async ({ input }) => {
      const { doctorId } = input;

      const today = new Date();
      const nextMonth = new Date(today);
      nextMonth.setMonth(today.getMonth() + 1);
      const startDate = today.toISOString().slice(0, 10);
      const endDate = nextMonth.toISOString().slice(0, 10);

      const leaves = await db
        .select()
        .from(doctorAvailabilityTable)
        .where(and(
          eq(doctorAvailabilityTable.doctorId, doctorId),
          eq(doctorAvailabilityTable.isLeave, true),
          sql`${doctorAvailabilityTable.date} >= ${startDate}`,
          sql`${doctorAvailabilityTable.date} <= ${endDate}`
        ));

      // Group continuous leave dates into ranges
      const sortedDates = leaves
        .map(l => l.date)
        .sort();

      const ranges: { startDate: string, endDate: string }[] = [];
      if (sortedDates.length > 0) {
        let rangeStart = sortedDates[0];
        let prevDate = new Date(sortedDates[0]);

        for (let i = 1; i < sortedDates.length; i++) {
          const currDate = new Date(sortedDates[i]);
          const diff = (currDate.getTime() - prevDate.getTime()) / (1000 * 60 * 60 * 24);
          if (diff === 1) {
            // Continue the range
            prevDate = currDate;
          } else {
            // End current range and start new
            ranges.push({ startDate: rangeStart, endDate: prevDate.toISOString().slice(0, 10) });
            rangeStart = sortedDates[i];
            prevDate = currDate;
          }
        }
        // Push the last range
        ranges.push({ startDate: rangeStart, endDate: prevDate.toISOString().slice(0, 10) });
      }

      return { doctorId, leaveRanges: ranges, leaves };
    }),

  updateDoctorInning: protectedProcedure
    .input(z.object({
      doctorId: z.number(),
      date: z.string(),
      isPaused: z.boolean(),
      pauseReason: z.string().optional(),
    }))
    .mutation(async ({ input }) => {
      const { doctorId, date, isPaused, pauseReason } = input;

      // Build update object
      const updateObj: any = { isPaused };
      if (isPaused) {
        if (!pauseReason) {
          throw new ApiError('pauseReason required when pausing', 400);
        }
        updateObj.pauseReason = pauseReason;
      } else {
        updateObj.pauseReason = null;
      }

      // Update doctorAvailabilityTable for given doctor and date
      const result = await db.update(doctorAvailabilityTable)
        .set(updateObj)
        .where(and(
          eq(doctorAvailabilityTable.doctorId, doctorId),
          eq(doctorAvailabilityTable.date, date)
        ));

      return { success: true, updated: result };
    }),
});
