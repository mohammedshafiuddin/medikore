import { z } from "zod";
import { protectedProcedure, publicProcedure, router } from "../trpc";
import { db } from "../../db/db_index";
import {
  tokenInfoTable,
  usersTable,
  mobileNumbersTable,
  doctorAvailabilityTable,
  hospitalEmployeesTable,
  hospitalTable,
  userInfoTable,
  doctorInfoTable,
  offlineTokensTable,
  doctorSpecializationsTable,
  specializationsTable,
  userRolesTable,
  roleInfoTable,
} from "../../db/schema";
import { eq, and, sql, desc, inArray, gte, lte, like, or } from "drizzle-orm";
import { ApiError } from "../../lib/api-error";
import { DESIGNATIONS } from "src/lib/const-strings";
import { ROLE_NAMES } from "../../lib/roles-manager";
import {
  BookTokenResponse,
  DoctorTodaysTokensResponse,
  DoctorTodayToken,
  HospitalTodaysTokensResponse,
  DoctorTokenSummary,
} from "@commonTypes";

const formatIsoDate = (date: string) => {
  if (date.includes("-")) {
    return date;
  }
  return new Date(date).toISOString().split("T")[0];
};

export const tokenRouter = router({
  bookToken: publicProcedure
    .input(
      z.object({
        doctorId: z.number(),
        userId: z.number(),
        tokenDate: z.string(),
        description: z.string().optional(),
      })
    )
    .mutation(async ({ input }) => {
      const { doctorId, userId, tokenDate, description } = input;
      const formattedDate = formatIsoDate(tokenDate);

      const doctor = await db.query.usersTable.findFirst({
        where: eq(usersTable.id, doctorId),
      });
      if (!doctor) {
        throw new ApiError("Doctor not found", 404);
      }

      const doctorInfo = await db.query.doctorInfoTable.findFirst({
        where: eq(doctorInfoTable.userId, doctorId),
      });
      if (!doctorInfo) {
        throw new ApiError("User is not registered as a doctor", 400);
      }

      const user = await db.query.usersTable.findFirst({
        where: eq(usersTable.id, userId),
      });
      if (!user) {
        throw new ApiError("User not found", 404);
      }

      const availability = await db.query.doctorAvailabilityTable.findFirst({
        where: and(
          eq(doctorAvailabilityTable.doctorId, doctorId),
          eq(doctorAvailabilityTable.date, formattedDate)
        ),
      });

      if (!availability) {
        throw new ApiError(
          "Doctor is not available for booking on this date",
          400
        );
      }

      if (availability.isStopped) {
        throw new ApiError(
          "Doctor is not accepting appointments for this date",
          400
        );
      }

      const availableTokens =
        availability.totalTokenCount - availability.filledTokenCount;
      if (availableTokens <= 0) {
        throw new ApiError("No more appointments available for this date", 400);
      }

      const result = await db.transaction(async (tx) => {
        const nextQueueNumber = availability.filledTokenCount + 1;

        const [newToken] = await tx
          .insert(tokenInfoTable)
          .values({
            doctorId,
            userId,
            tokenDate: formattedDate,
            queueNum: nextQueueNumber,
            description: description || null,
            createdAt: new Date().toISOString().split("T")[0],
            paymentId: Number(2),
          })
          .returning();

        await tx
          .update(doctorAvailabilityTable)
          .set({
            filledTokenCount: availability.filledTokenCount + 1,
          })
          .where(eq(doctorAvailabilityTable.id, availability.id));

        const response: BookTokenResponse = {
          message: "Token booked successfully",
          token: {
            id: newToken.id,
            doctorId: newToken.doctorId,
            userId: newToken.userId,
            tokenDate: newToken.tokenDate,
            queueNumber: newToken.queueNum,
            description: newToken.description,
            createdAt: newToken.createdAt,
          },
        };
        return response;
      });

      return result;
    }),

  updateDoctorAvailability: publicProcedure
    .input(
      z.object({
        doctorId: z.number(),
        date: z.string(),
        tokenCount: z.number(),
        isStopped: z.boolean().optional(),
        filledTokenCount: z.number().optional(),
        consultationsDone: z.number().optional(),
        isLeave: z.boolean().optional(),
      })
    )
    .mutation(async ({ input }) => {
      const {
        doctorId,
        date,
        tokenCount,
        isStopped,
        filledTokenCount,
        consultationsDone,
        isLeave,
      } = input;

      const formattedDate = formatIsoDate(date);

      const doctor = await db.query.usersTable.findFirst({
        where: eq(usersTable.id, doctorId),
      });
      if (!doctor) {
        throw new ApiError("Doctor not found", 404);
      }

      const doctorInfo = await db.query.doctorInfoTable.findFirst({
        where: eq(doctorInfoTable.userId, doctorId),
      });
      if (!doctorInfo) {
        throw new ApiError("User is not registered as a doctor", 400);
      }

      const existingAvailability =
        await db.query.doctorAvailabilityTable.findFirst({
          where: and(
            eq(doctorAvailabilityTable.doctorId, doctorId),
            eq(doctorAvailabilityTable.date, formattedDate)
          ),
        });

      const result = await db.transaction(async (tx) => {
        if (existingAvailability) {
          if (tokenCount < existingAvailability.filledTokenCount) {
            throw new ApiError(
              `Cannot reduce token count below already filled tokens (${existingAvailability.filledTokenCount})`,
              400
            );
          }

          const [availability] = await tx
            .update(doctorAvailabilityTable)
            .set({
              totalTokenCount: tokenCount,
              isStopped:
                isStopped !== undefined
                  ? isStopped
                  : existingAvailability.isStopped,
              filledTokenCount:
                filledTokenCount !== undefined
                  ? filledTokenCount
                  : existingAvailability.filledTokenCount,
              consultationsDone:
                consultationsDone !== undefined
                  ? consultationsDone
                  : existingAvailability.consultationsDone,
              isLeave:
                isLeave !== undefined ? isLeave : existingAvailability.isLeave,
            })
            .where(eq(doctorAvailabilityTable.id, existingAvailability.id))
            .returning();

          return {
            message: "Doctor availability updated successfully",
            availability: {
              id: availability.id,
              doctorId: availability.doctorId,
              date: availability.date,
              totalTokenCount: availability.totalTokenCount,
              filledTokenCount: availability.filledTokenCount,
              consultationsDone: availability.consultationsDone,
              isStopped: availability.isStopped,
              availableTokens:
                availability.totalTokenCount - availability.filledTokenCount,
            },
          };
        }

        const [availability] = await tx
          .insert(doctorAvailabilityTable)
          .values({
            doctorId,
            date: formattedDate,
            totalTokenCount: tokenCount,
            filledTokenCount: 0,
            consultationsDone: consultationsDone ?? 0,
            isStopped: isStopped ?? false,
            isLeave: isLeave ?? false,
          })
          .returning();

        return {
          message: "Doctor availability created successfully",
          availability: {
            id: availability.id,
            doctorId: availability.doctorId,
            date: availability.date,
            totalTokenCount: availability.totalTokenCount,
            filledTokenCount: availability.filledTokenCount,
            consultationsDone: availability.consultationsDone,
            isStopped: availability.isStopped,
            availableTokens:
              availability.totalTokenCount - availability.filledTokenCount,
          },
        };
      });

      return result;
    }),

  getDoctorAvailabilityForNextDays: publicProcedure
    .input(
      z.object({
        doctorId: z.number(),
        fullMonth: z.boolean().optional(),
      })
    )
    .query(async ({ input }) => {
      const { doctorId, fullMonth = false } = input;

      const doctor = await db.query.usersTable.findFirst({
        where: eq(usersTable.id, doctorId),
      });
      if (!doctor) {
        throw new ApiError("Doctor not found", 404);
      }

      const doctorInfo = await db.query.doctorInfoTable.findFirst({
        where: eq(doctorInfoTable.userId, doctorId),
      });
      if (!doctorInfo) {
        throw new ApiError("User is not registered as a doctor", 400);
      }

      const daysCount = fullMonth ? 30 : 3;
      const today = new Date();
      const nextDays: string[] = [];
      for (let i = 0; i < daysCount; i += 1) {
        const nextDay = new Date(today);
        nextDay.setDate(today.getDate() + i);
        nextDays.push(nextDay.toISOString().split("T")[0]);
      }

      const availabilityResults = await Promise.all(
        nextDays.map(async (date) => {
          const availability = await db.query.doctorAvailabilityTable.findFirst(
            {
              where: and(
                eq(doctorAvailabilityTable.doctorId, doctorId),
                eq(doctorAvailabilityTable.date, date)
              ),
            }
          );

          return {
            date,
            availability: availability
              ? {
                  id: availability.id,
                  doctorId: availability.doctorId,
                  date: availability.date,
                  totalTokenCount: availability.totalTokenCount,
                  filledTokenCount: availability.filledTokenCount,
                  consultationsDone: availability.consultationsDone,
                  isStopped: availability.isStopped,
                  availableTokens:
                    availability.totalTokenCount -
                    availability.filledTokenCount,
                  isLeave: availability.isLeave,
                  isPaused: availability.isPaused,
                  pauseReason: availability.pauseReason ?? null,
                }
              : null,
          };
        })
      );

      return {
        message: fullMonth
          ? "Doctor availability for the next 30 days retrieved successfully"
          : "Doctor availability for the next 3 days retrieved successfully",
        doctorId,
        availabilities: availabilityResults,
      };
    }),

  createLocalToken: protectedProcedure
    .input(
      z.object({
        mobileNumber: z.string(),
        patientName: z.string(),
        age: z.string().optional(),
        gender: z.string(),
        reason: z.string().optional(),
        doctorId: z.number(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const { mobileNumber, patientName, age, gender, reason, doctorId } =
        input;
      const tokenDate = new Date().toISOString().split("T")[0];

      if (!mobileNumber || !patientName || !doctorId) {
        throw new ApiError(
          "Missing required fields: mobileNumber, patientName, and doctorId are required",
          400
        );
      }

      const result = await db.transaction(async (tx) => {
        let mobileRecord = await tx.query.mobileNumbersTable.findFirst({
          where: eq(mobileNumbersTable.mobile, mobileNumber),
        });

        if (!mobileRecord) {
          [mobileRecord] = await tx
            .insert(mobileNumbersTable)
            .values({ mobile: mobileNumber })
            .returning();
        }

        let user = await tx.query.usersTable.findFirst({
          where: and(
            eq(usersTable.mobileId, mobileRecord.id),
            eq(usersTable.name, patientName)
          ),
        });

        if (!user) {
          [user] = await tx
            .insert(usersTable)
            .values({
              name: patientName,
              mobileId: mobileRecord.id,
            })
            .returning();

          await tx.insert(userInfoTable).values({
            userId: user.id,
            age: age ? Number.parseInt(age, 10) : null,
            gender: gender as any,
          });

          const generalUserRole = await tx.query.roleInfoTable.findFirst({
            where: eq(roleInfoTable.name, ROLE_NAMES.GENERAL_USER),
          });

          if (generalUserRole) {
            await tx.insert(userRolesTable).values({
              userId: user.id,
              roleId: generalUserRole.id,
              addDate: new Date().toISOString().split("T")[0],
            });
          }
        }

        const availability = await tx.query.doctorAvailabilityTable.findFirst({
          where: and(
            eq(doctorAvailabilityTable.doctorId, doctorId),
            eq(doctorAvailabilityTable.date, tokenDate)
          ),
        });

        if (!availability) {
          throw new ApiError(
            "Doctor is not available for booking on this date",
            400
          );
        }
        if (availability.isStopped) {
          throw new ApiError(
            "Doctor is not accepting appointments for this date",
            400
          );
        }
        const availableTokens =
          availability.totalTokenCount - availability.filledTokenCount;
        if (availableTokens <= 0) {
          throw new ApiError(
            "No more appointments available for this date",
            400
          );
        }

        const nextQueueNumber = availability.filledTokenCount + 1;
        const [newToken] = await tx
          .insert(tokenInfoTable)
          .values({
            doctorId,
            userId: user.id,
            tokenDate,
            queueNum: nextQueueNumber,
            description: reason ?? null,
            createdAt: new Date().toISOString().split("T")[0],
            paymentId: Number(2),
          })
          .returning();

        await tx
          .update(doctorAvailabilityTable)
          .set({
            filledTokenCount: availability.filledTokenCount + 1,
          })
          .where(eq(doctorAvailabilityTable.id, availability.id));

        return {
          message: "Token booked successfully",
          token: {
            id: newToken.id,
            doctorId: newToken.doctorId,
            userId: newToken.userId,
            tokenDate: newToken.tokenDate,
            queueNumber: newToken.queueNum,
            description: newToken.description,
            createdAt: newToken.createdAt,
          },
        };
      });

      return result;
    }),

  getHospitalTodaysTokens: protectedProcedure.query(async ({ ctx }) => {
    const userId = ctx.user?.userId;
    if (!userId) {
      throw new ApiError("User not authenticated", 401);
    }

    const hospitalEmployee = await db.query.hospitalEmployeesTable.findFirst({
      where: eq(hospitalEmployeesTable.userId, userId),
    });

    if (!hospitalEmployee) {
      throw new ApiError("User is not associated with any hospital", 404);
    }

    const hospital = await db.query.hospitalTable.findFirst({
      where: eq(hospitalTable.id, hospitalEmployee.hospitalId),
    });

    if (!hospital) {
      throw new ApiError("Hospital not found", 404);
    }

    const hospitalDoctors = await db.query.hospitalEmployeesTable.findMany({
      where: and(
        eq(hospitalEmployeesTable.hospitalId, hospitalEmployee.hospitalId),
        eq(hospitalEmployeesTable.designation, DESIGNATIONS.DOCTOR)
      ),
    });

    if (!hospitalDoctors.length) {
      const response: HospitalTodaysTokensResponse = {
        message: "No doctors found in this hospital",
        hospitalId: hospitalEmployee.hospitalId,
        hospitalName: hospital.name,
        date: new Date().toISOString().split("T")[0],
        doctors: [],
      };
      return response;
    }

    const today = new Date().toISOString().split("T")[0];
    const doctorSummaries: DoctorTokenSummary[] = [];

    for (const doctorEntry of hospitalDoctors) {
      const doctor = await db.query.usersTable.findFirst({
        where: eq(usersTable.id, doctorEntry.userId),
      });
      if (!doctor) continue;

      const doctorSpecializationsList =
        await db.query.doctorSpecializationsTable.findMany({
          where: eq(doctorSpecializationsTable.doctorId, doctorEntry.userId),
          with: {
            specialization: true,
          },
        });
      const specializationNames = doctorSpecializationsList.map(
        (spec) => spec.specialization.name
      );

      const availability = await db.query.doctorAvailabilityTable.findFirst({
        where: and(
          eq(doctorAvailabilityTable.doctorId, doctorEntry.userId),
          eq(doctorAvailabilityTable.date, today)
        ),
      });

      const tokens = await db.query.tokenInfoTable.findMany({
        where: and(
          eq(tokenInfoTable.doctorId, doctorEntry.userId),
          eq(tokenInfoTable.tokenDate, today)
        ),
        with: {
          user: {
            with: {
              mobileNumber: true,
            },
          },
        },
        orderBy: tokenInfoTable.queueNum,
      });

      const totalTokens = tokens.length;
      const completedTokens = availability?.consultationsDone ?? 0;
      const currentTokenNumber = availability
        ? availability.consultationsDone + 1
        : null;
      const inProgressTokens =
        currentTokenNumber && currentTokenNumber <= totalTokens ? 1 : 0;
      const upcomingTokens = Math.max(
        0,
        totalTokens - completedTokens - inProgressTokens
      );

      const individualTokens = tokens.map((token) => ({
        id: token.id,
        queueNumber: token.queueNum,
        patientId: token.userId,
        patientName: token.user.name,
        patientMobile: token.user.mobileNumber?.mobile,
        description: token.description,
        status: token.status! as any,
      }));

      doctorSummaries.push({
        id: doctorEntry.userId,
        name: doctor.name,
        specializations: specializationNames,
        totalTokens,
        completedTokens,
        inProgressTokens,
        upcomingTokens,
        currentTokenNumber,
        tokens: individualTokens,
      });
    }

    const response: HospitalTodaysTokensResponse = {
      message: "Today's tokens retrieved successfully",
      hospitalId: hospitalEmployee.hospitalId,
      hospitalName: hospital.name,
      date: today,
      doctors: doctorSummaries,
    };

    return response;
  }),

  getDoctorTodaysTokens: protectedProcedure
    .input(z.object({ doctorId: z.number() }))
    .query(async ({ input, ctx }) => {
      const { doctorId } = input;
      const userId = ctx.user?.userId;

      if (!userId) {
        throw new ApiError("User not authenticated", 401);
      }

      const doctor = await db.query.usersTable.findFirst({
        where: eq(usersTable.id, doctorId),
      });
      if (!doctor) {
        throw new ApiError("Doctor not found", 404);
      }

      const today = new Date().toISOString().split("T")[0];

      let isAuthorized = doctorId === userId;
      if (!isAuthorized) {
        const userHospital = await db.query.hospitalEmployeesTable.findFirst({
          where: eq(hospitalEmployeesTable.userId, userId),
        });

        if (userHospital) {
          const doctorInSameHospital =
            await db.query.hospitalEmployeesTable.findFirst({
              where: and(
                eq(hospitalEmployeesTable.userId, doctorId),
                eq(hospitalEmployeesTable.hospitalId, userHospital.hospitalId)
              ),
            });
          isAuthorized = !!doctorInSameHospital;
        }
      }

      if (!isAuthorized) {
        throw new ApiError("Not authorized to view this doctor's tokens", 403);
      }

      const availability = await db.query.doctorAvailabilityTable.findFirst({
        where: and(
          eq(doctorAvailabilityTable.doctorId, doctorId),
          eq(doctorAvailabilityTable.date, today)
        ),
      });

      const onlineTokens = await db.query.tokenInfoTable.findMany({
        where: and(
          eq(tokenInfoTable.doctorId, doctorId),
          eq(tokenInfoTable.tokenDate, today)
        ),
        with: {
          user: {
            with: {
              mobileNumber: true,
            },
          },
        },
        orderBy: tokenInfoTable.queueNum,
      });

      const allTokens = onlineTokens
        .map((token) => ({
          type: "online",
          id: token.id,
          queueNum: token.queueNum,
          patientId: token.userId,
          patientName: token.user.name,
          patientMobile: token.user.mobileNumber?.mobile,
          description: token.description,
          status: token.status,
        }))
        .sort((a, b) => a.queueNum - b.queueNum);

      const currentTokenNumber = availability
        ? availability.consultationsDone + 1
        : null;
      const completedTokens = availability?.consultationsDone ?? 0;

      const formattedTokens: DoctorTodayToken[] = allTokens.map((token) => ({
        id: token.id,
        queueNumber: token.queueNum,
        patientId: token.patientId,
        patientName: token.patientName,
        patientMobile: token.patientMobile,
        description: token.description,
        status: String(token.status) as any,
      }));

      const response: DoctorTodaysTokensResponse = {
        message: "Doctor's today's tokens retrieved successfully",
        doctorId,
        doctorName: doctor.name,
        date: today,
        currentTokenNumber,
        totalTokens: allTokens.length,
        completedTokens,
        tokens: formattedTokens,
      };

      return response;
    }),

  updateTokenStatus: protectedProcedure
    .input(
      z.object({
        tokenId: z.number(),
        status: z.string().optional(),
        consultationNotes: z.string().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const { tokenId, status, consultationNotes } = input;
      const userId = ctx.user?.userId;

      if (!userId) {
        throw new ApiError("User not authenticated", 401);
      }

      if (!status && !consultationNotes) {
        throw new ApiError("Status or consultation notes are required", 400);
      }

      const validStatuses = [
        "UPCOMING",
        "IN_PROGRESS",
        "COMPLETED",
        "MISSED",
        "CANCELLED",
      ];
      if (status && !validStatuses.includes(status)) {
        throw new ApiError(
          "Invalid status. Must be one of: UPCOMING, IN_PROGRESS, COMPLETED, MISSED, CANCELLED",
          400
        );
      }

      const token = await db.query.tokenInfoTable.findFirst({
        where: eq(tokenInfoTable.id, tokenId),
      });
      if (!token) {
        throw new ApiError("Token not found", 404);
      }

      const isDoctor = token.doctorId === userId;
      let isHospitalAdmin = false;

      if (!isDoctor) {
        const doctorHospital = await db.query.hospitalEmployeesTable.findFirst({
          where: eq(hospitalEmployeesTable.userId, token.doctorId),
        });

        if (doctorHospital) {
          const userHospital = await db.query.hospitalEmployeesTable.findFirst({
            where: and(
              eq(hospitalEmployeesTable.userId, userId),
              eq(hospitalEmployeesTable.hospitalId, doctorHospital.hospitalId),
              eq(
                hospitalEmployeesTable.designation,
                DESIGNATIONS.HOSPITAL_ADMIN
              )
            ),
          });
          isHospitalAdmin = !!userHospital;
        }
      }

      if (!isDoctor && !isHospitalAdmin) {
        throw new ApiError("Not authorized to update this token", 403);
      }

      const updateData: Record<string, unknown> = {};
      if (status) updateData.status = status;
      if (consultationNotes) updateData.consultationNotes = consultationNotes;

      const [updatedToken] = await db
        .update(tokenInfoTable)
        .set(updateData)
        .where(eq(tokenInfoTable.id, tokenId))
        .returning();

      if (status === "COMPLETED" || status === "MISSED") {
        const availability = await db.query.doctorAvailabilityTable.findFirst({
          where: and(
            eq(doctorAvailabilityTable.doctorId, token.doctorId),
            eq(doctorAvailabilityTable.date, token.tokenDate)
          ),
        });

        if (availability) {
          await db
            .update(doctorAvailabilityTable)
            .set({
              consultationsDone: availability.consultationsDone + 1,
            })
            .where(eq(doctorAvailabilityTable.id, availability.id));
        }
      }

      return {
        message: "Token updated successfully",
        token: updatedToken,
      };
    }),

  createOfflineToken: protectedProcedure
    .input(
      z.object({
        doctorId: z.number(),
        patientName: z.string(),
        patientMobile: z.string(),
        symptoms: z.string().optional(),
        date: z.string(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const { doctorId, patientName, patientMobile, symptoms, date } = input;
      const adminUserId = ctx.user?.userId;
      const formattedDate = formatIsoDate(date);

      if (!adminUserId) {
        throw new ApiError("User not authenticated", 401);
      }

      if (!doctorId || !patientName || !patientMobile || !formattedDate) {
        throw new ApiError(
          "Missing required fields: doctorId, patientName, patientMobile, and date are required",
          400
        );
      }

      const doctorHospitalEmployee =
        await db.query.hospitalEmployeesTable.findFirst({
          where: eq(hospitalEmployeesTable.userId, doctorId),
        });
      if (!doctorHospitalEmployee) {
        throw new ApiError("Doctor is not associated with any hospital", 404);
      }

      const adminHospitalEmployee =
        await db.query.hospitalEmployeesTable.findFirst({
          where: and(
            eq(hospitalEmployeesTable.userId, adminUserId),
            eq(
              hospitalEmployeesTable.hospitalId,
              doctorHospitalEmployee.hospitalId
            ),
            eq(hospitalEmployeesTable.designation, DESIGNATIONS.HOSPITAL_ADMIN)
          ),
        });
      if (!adminHospitalEmployee) {
        throw new ApiError(
          "Not authorized to create offline tokens for this doctor. Only hospital admins can create offline tokens for doctors in their hospital.",
          403
        );
      }

      const doctor = await db.query.usersTable.findFirst({
        where: eq(usersTable.id, doctorId),
      });
      if (!doctor) {
        throw new ApiError("Doctor not found", 404);
      }

      const doctorInfo = await db.query.doctorInfoTable.findFirst({
        where: eq(doctorInfoTable.userId, doctorId),
      });
      if (!doctorInfo) {
        throw new ApiError("User is not registered as a doctor", 400);
      }

      const availability = await db.query.doctorAvailabilityTable.findFirst({
        where: and(
          eq(doctorAvailabilityTable.doctorId, doctorId),
          eq(doctorAvailabilityTable.date, formattedDate)
        ),
      });

      if (!availability) {
        throw new ApiError(
          "Doctor is not available for booking on this date",
          400
        );
      }
      if (availability.isStopped) {
        throw new ApiError(
          "Doctor is not accepting appointments for this date",
          400
        );
      }
      const availableTokens =
        availability.totalTokenCount - availability.filledTokenCount;
      if (availableTokens <= 0) {
        throw new ApiError("No more appointments available for this date", 400);
      }

      const result = await db.transaction(async (tx) => {
        const nextQueueNumber = availability.filledTokenCount + 1;

        const [offlineToken] = await tx
          .insert(offlineTokensTable)
          .values({
            doctorId,
            patientName,
            mobileNumber: patientMobile,
            date: formattedDate,
            tokenNum: nextQueueNumber,
            description: symptoms ?? null,
            createdAt: new Date().toISOString().split("T")[0],
          })
          .returning();

        await tx
          .update(doctorAvailabilityTable)
          .set({
            filledTokenCount: availability.filledTokenCount + 1,
          })
          .where(eq(doctorAvailabilityTable.id, availability.id));

        return {
          message: "Offline token created successfully",
          token: {
            id: offlineToken.id,
            doctorId: offlineToken.doctorId,
            patientName: offlineToken.patientName,
            mobileNumber: offlineToken.mobileNumber,
            tokenDate: offlineToken.date,
            queueNumber: offlineToken.tokenNum,
            description: offlineToken.description,
            createdAt: offlineToken.createdAt,
          },
        };
      });

      return result;
    }),

  searchDoctorTokens: protectedProcedure
    .input(
      z.object({
        doctorId: z.number(),
        query: z.string().optional(),
      })
    )
    .query(async ({ input }) => {
      const { doctorId, query } = input;
      const today = new Date().toISOString().split("T")[0];

      const conditions = [
        eq(tokenInfoTable.doctorId, doctorId),
        eq(tokenInfoTable.tokenDate, today),
      ];

      if (query) {
        const searchQuery = `%${String(query).toLowerCase()}%`;
        conditions.push(
          or(
            like(sql`CAST(${tokenInfoTable.queueNum} AS TEXT)`, searchQuery),
            like(sql`LOWER(${usersTable.name})`, searchQuery)
          ) as any
        );
      }

      const tokens = await db
        .select({
          id: tokenInfoTable.id,
          patientId: usersTable.id,
          queueNum: tokenInfoTable.queueNum,
          patientName: usersTable.name,
          patientMobile: mobileNumbersTable.mobile,
          description: tokenInfoTable.description,
          status: tokenInfoTable.status,
        })
        .from(tokenInfoTable)
        .leftJoin(usersTable, eq(usersTable.id, tokenInfoTable.userId))
        .leftJoin(
          mobileNumbersTable,
          eq(mobileNumbersTable.id, usersTable.mobileId)
        )
        .where(and(...conditions))
        .orderBy(tokenInfoTable.queueNum);

      return tokens.map((token) => ({
        type: "online",
        id: token.id,
        queueNumber: token.queueNum,
        patientId: token.patientId,
        patientName: token.patientName,
        patientMobile: token.patientMobile,
        description: token.description,
        status: token.status,
      }));
    }),

  getHospitalTokenHistory: protectedProcedure
    .input(
      z.object({
        page: z.number().default(1),
        limit: z.number().default(10),
        filters: z
          .object({
            doctorIds: z.array(z.number()).optional(),
            patientIds: z.array(z.number()).optional(),
            statuses: z.array(z.string()).optional(),
            startDate: z.string().nullable().optional(),
            endDate: z.string().nullable().optional(),
          })
          .optional(),
      })
    )
    .query(async ({ ctx, input }) => {
      const userId = ctx.user?.userId;
      if (!userId) {
        throw new ApiError("User not authenticated", 401);
      }

      const { page, limit, filters } = input;

      const hospitalEmployee = await db.query.hospitalEmployeesTable.findFirst({
        where: and(
          eq(hospitalEmployeesTable.userId, userId),
          eq(hospitalEmployeesTable.designation, DESIGNATIONS.HOSPITAL_ADMIN)
        ),
      });
      if (!hospitalEmployee) {
        throw new ApiError("Not authorized to view token history", 403);
      }

      const hospitalDoctors = await db.query.hospitalEmployeesTable.findMany({
        where: and(
          eq(hospitalEmployeesTable.hospitalId, hospitalEmployee.hospitalId),
          eq(hospitalEmployeesTable.designation, DESIGNATIONS.DOCTOR)
        ),
      });

      const hospitalDoctorIds = hospitalDoctors.map((doctor) => doctor.userId);
      if (!hospitalDoctorIds.length) {
        return {
          message: "No doctors found in this hospital",
          tokens: [],
          totalCount: 0,
          page,
          limit,
        };
      }

      const conditions = [inArray(tokenInfoTable.doctorId, hospitalDoctorIds)];

      if (filters?.doctorIds?.length) {
        conditions.push(inArray(tokenInfoTable.doctorId, filters.doctorIds));
      }

      if (filters?.patientIds?.length) {
        conditions.push(inArray(tokenInfoTable.userId, filters.patientIds));
      }

      if (filters?.statuses?.length) {
        conditions.push(inArray(tokenInfoTable.status, filters.statuses));
      }

      if (filters?.startDate) {
        conditions.push(gte(tokenInfoTable.tokenDate, filters.startDate));
      }

      if (filters?.endDate) {
        conditions.push(lte(tokenInfoTable.tokenDate, filters.endDate));
      }

      const offset = (page - 1) * limit;
      const combinedConditions = and(...conditions);

      const tokens = await db.query.tokenInfoTable.findMany({
        where: combinedConditions,
        with: {
          user: {
            with: {
              mobileNumber: true,
              userInfo: true,
            },
          },
          doctor: true,
        },
        orderBy: [desc(tokenInfoTable.tokenDate), tokenInfoTable.queueNum],
        limit,
        offset,
      });

      const totalCountResult = await db
        .select({ count: sql<number>`count(*)` })
        .from(tokenInfoTable)
        .where(combinedConditions);

      const totalCount = totalCountResult[0].count;

      const formattedTokens = tokens.map((token) => ({
        id: token.id,
        queueNum: token.queueNum,
        tokenDate: token.tokenDate,
        doctorName: token.doctor.name,
        patientName: token.user.name,
        patientMobile: token.user.mobileNumber?.mobile,
        status: token.status,
        description: token.description,
      }));

      return {
        message: "Token history retrieved successfully",
        tokens: formattedTokens,
        totalCount,
        page,
        limit,
      };
    }),

  getHospitalPatientHistory: protectedProcedure
    .input(
      z.object({
        page: z.number().default(1),
        limit: z.number().default(10),
        filters: z
          .object({
            doctorIds: z.array(z.number()).optional(),
            patientIds: z.array(z.number()).optional(),
            statuses: z.array(z.string()).optional(),
            startDate: z.string().nullable().optional(),
            endDate: z.string().nullable().optional(),
          })
          .optional(),
      })
    )
    .query(async ({ ctx, input }) => {
      const userId = ctx.user?.userId;
      if (!userId) {
        throw new ApiError("User not authenticated", 401);
      }

      const { page, limit, filters } = input;

      const hospitalEmployee = await db.query.hospitalEmployeesTable.findFirst({
        where: and(
          eq(hospitalEmployeesTable.userId, userId),
          eq(hospitalEmployeesTable.designation, DESIGNATIONS.HOSPITAL_ADMIN)
        ),
      });
      if (!hospitalEmployee) {
        throw new ApiError("Not authorized to view patient history", 403);
      }

      const hospitalDoctors = await db.query.hospitalEmployeesTable.findMany({
        where: and(
          eq(hospitalEmployeesTable.hospitalId, hospitalEmployee.hospitalId),
          eq(hospitalEmployeesTable.designation, DESIGNATIONS.DOCTOR)
        ),
      });

      const doctorIds = hospitalDoctors.map((doctor) => doctor.userId);
      if (!doctorIds.length) {
        return {
          message: "No doctors found in this hospital",
          patients: [],
          totalCount: 0,
          page,
          limit,
        };
      }

      const conditions = [inArray(tokenInfoTable.doctorId, doctorIds)];

      if (filters?.doctorIds?.length) {
        conditions.push(inArray(tokenInfoTable.doctorId, filters.doctorIds));
      }

      if (filters?.patientIds?.length) {
        conditions.push(inArray(tokenInfoTable.userId, filters.patientIds));
      }

      if (filters?.statuses && filters.statuses.length > 0) {
        conditions.push(inArray(tokenInfoTable.status, filters.statuses));
      }

      if (filters?.startDate) {
        conditions.push(gte(tokenInfoTable.tokenDate, filters.startDate));
      }

      if (filters?.endDate) {
        conditions.push(lte(tokenInfoTable.tokenDate, filters.endDate));
      }

      const combinedConditions = and(...conditions);

      const tokens = await db.query.tokenInfoTable.findMany({
        where: combinedConditions,
        with: {
          user: {
            with: {
              mobileNumber: true,
              userInfo: true,
            },
          },
          doctor: true,
        },
        orderBy: [desc(tokenInfoTable.tokenDate), tokenInfoTable.queueNum],
      });

      const tokensByPatient = tokens.reduce<Record<number, typeof tokens>>(
        (acc, token) => {
          if (!acc[token.userId]) {
            acc[token.userId] = [];
          }
          acc[token.userId].push(token);
          return acc;
        },
        {}
      );

      const allPatients = Object.entries(tokensByPatient).map(
        ([patientId, patientTokens]) => {
          const sortedTokens = [...patientTokens].sort(
            (a, b) =>
              new Date(a.tokenDate).getTime() - new Date(b.tokenDate).getTime()
          );

          const firstVisitDate =
            sortedTokens.length > 0 ? sortedTokens[0].tokenDate : "";
          const lastVisitDate =
            sortedTokens.length > 0
              ? sortedTokens[sortedTokens.length - 1].tokenDate
              : "";

          const totalTokens = patientTokens.length;
          const completedTokens = patientTokens.filter(
            (t) => t.status === "COMPLETED"
          ).length;
          const upcomingTokens = patientTokens.filter(
            (t) => t.status === "UPCOMING"
          ).length;

          return {
            id: Number(patientId),
            name: patientTokens[0].user.name,
            mobile: patientTokens[0].user.mobileNumber?.mobile ?? "",
            age: patientTokens[0].user.userInfo?.age ?? null,
            gender: patientTokens[0].user.userInfo?.gender ?? null,
            totalTokens,
            completedTokens,
            upcomingTokens,
            firstVisitDate,
            lastVisitDate,
            tokens: patientTokens.map((token) => ({
              id: token.id,
              queueNum: token.queueNum,
              tokenDate: token.tokenDate,
              doctorName: token.doctor.name,
              status: token.status,
              description: token.description,
              consultationNotes: token.consultationNotes ?? undefined,
            })),
          };
        }
      );

      const offset = (page - 1) * limit;
      const totalCount = allPatients.length;
      const paginatedPatients = allPatients.slice(offset, offset + limit);

      return {
        message: "Patient history retrieved successfully",
        patients: paginatedPatients,
        totalCount,
        page,
        limit,
      };
    }),
});
