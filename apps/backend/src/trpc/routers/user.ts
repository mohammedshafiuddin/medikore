import { z } from 'zod';
import { protectedProcedure, router } from '../trpc';
import { db } from '../../db/db_index';
import {
  usersTable,
  userInfoTable,
  doctorInfoTable,
  hospitalEmployeesTable,
  hospitalTable,
  doctorSpecializationsTable,
  specializationsTable,
  mobileNumbersTable,
  doctorSecretariesTable,
  tokenInfoTable,
  notifCredsTable,
  userRolesTable,
  roleInfoTable,
  doctorAvailabilityTable,
} from '../../db/schema';
import {
  eq,
  and,
  desc,
  sql,
  or,
  ne,
  inArray,
  gte,
  isNotNull,
} from 'drizzle-orm';
import { ApiError } from '../../lib/api-error';
import { DESIGNATIONS } from 'src/lib/const-strings';
import roleManager, { ROLE_NAMES } from '../../lib/roles-manager';
import { imageUploadS3, generateSignedUrlFromS3Url } from '../../lib/s3-client';
import bcrypt from 'bcryptjs';

export const userRouter = router({
  getUserById: protectedProcedure
    .input(z.object({ userId: z.number() }))
    .query(async ({ input }) => {
      const { userId } = input;

      const user = await db.query.usersTable.findFirst({
        where: eq(usersTable.id, userId),
        with: {
          roles: {
            with: {
              role: true,
            },
          },
          mobileNumber: true,
        },
      });

      if (!user) {
        throw new ApiError('User not found', 404);
      }

      const roleNames = user.roles.map((r) => r.role.name);
      const isDoctor = roleNames.includes('doctor');

      let signedProfilePicUrl = null;
      if (user.profilePicUrl) {
        signedProfilePicUrl = await generateSignedUrlFromS3Url(user.profilePicUrl);
      }

      const userResponse = {
        id: user.id,
        name: user.name,
        email: user.email,
        mobile: user.mobileNumber?.mobile,
        username: user.username,
        address: user.address,
        profilePicUrl: signedProfilePicUrl,
        joinDate: user.joinDate,
        role: roleNames[0],
        roles: roleNames,
      };

      if (isDoctor) {
        const doctorInfo = await db.query.doctorInfoTable.findFirst({
          where: eq(doctorInfoTable.userId, userId),
        });

        if (doctorInfo) {
          const hospital = await db
            .select({
              hospitalName: hospitalTable.name,
              id: hospitalTable.id,
            })
            .from(hospitalEmployeesTable)
            .innerJoin(
              hospitalTable,
              eq(hospitalEmployeesTable.hospitalId, hospitalTable.id)
            )
            .where(eq(hospitalEmployeesTable.userId, user.id));

          const specializations = await db.query.doctorSpecializationsTable.findMany({
            where: eq(doctorSpecializationsTable.doctorId, user.id),
            with: {
              specialization: true,
            },
          });

          return {
            ...userResponse,
            doctorId: doctorInfo.id,
            qualifications: doctorInfo.qualifications,
            dailyTokenCount: doctorInfo.dailyTokenCount,
            consultationFee: doctorInfo.consultationFee,
            hospital: hospital[0]?.hospitalName,
            hospitalId: hospital[0]?.id,
            description: doctorInfo.description,
            yearsOfExperience: doctorInfo.yearsOfExperience,
            specializations: specializations.map((s) => ({
              id: s.specialization.id,
              name: s.specialization.name,
              description: s.specialization.description,
            })),
          };
        }
      }

      return userResponse;
    }),

  getDoctorById: protectedProcedure
    .input(z.object({ userId: z.number() }))
    .query(async ({ input }) => {
      const { userId } = input;

      const user = await db.query.usersTable.findFirst({
        where: eq(usersTable.id, userId),
        with: {
          roles: {
            with: {
              role: true,
            },
          },
          mobileNumber: true,
        },
      });

      if (!user) {
        throw new ApiError('User not found', 404);
      }

      const roleNames = user.roles.map((r) => r.role.name);
      if (!roleNames.includes(ROLE_NAMES.DOCTOR)) {
        throw new ApiError('User is not a doctor', 400);
      }

      let signedProfilePicUrl = null;
      if (user.profilePicUrl) {
        signedProfilePicUrl = await generateSignedUrlFromS3Url(
          user.profilePicUrl
        );
      }

      const doctorInfo = await db.query.doctorInfoTable.findFirst({
        where: eq(doctorInfoTable.userId, userId),
      });

      if (!doctorInfo) {
        throw new ApiError('Doctor information not found', 404);
      }

      const hospital = await db
        .select({
          hospitalName: hospitalTable.name,
          id: hospitalTable.id,
        })
        .from(hospitalEmployeesTable)
        .innerJoin(
          hospitalTable,
          eq(hospitalEmployeesTable.hospitalId, hospitalTable.id)
        )
        .where(eq(hospitalEmployeesTable.userId, user.id));

      const specializations = await db.query.doctorSpecializationsTable.findMany(
        {
          where: eq(doctorSpecializationsTable.doctorId, user.id),
          with: {
            specialization: true,
          },
        }
      );

      const today = new Date().toISOString().split('T')[0];
      const todayAvailability = await db.query.doctorAvailabilityTable.findFirst(
        {
          where: and(
            eq(doctorAvailabilityTable.doctorId, user.id),
            eq(doctorAvailabilityTable.date, today)
          ),
        }
      );

      return {
        id: user.id,
        name: user.name,
        username: user.username,
        email: user.email,
        mobile: user.mobileNumber?.mobile,
        profilePicUrl: signedProfilePicUrl,
        address: user.address,
        joinDate: user.joinDate,
        role: roleNames[0],
        roles: roleNames,
        doctorId: doctorInfo.id,
        qualifications: doctorInfo.qualifications,
        dailyTokenCount: doctorInfo.dailyTokenCount,
        consultationFee: doctorInfo.consultationFee,
        hospital: hospital[0]?.hospitalName,
        hospitalId: hospital[0]?.id,
        description: doctorInfo.description,
        yearsOfExperience: doctorInfo.yearsOfExperience,
        specializations: specializations.map((s) => ({
          id: s.specialization.id,
          name: s.specialization.name,
          description: s.specialization.description,
        })),
        isConsultationsPaused: todayAvailability?.isPaused ?? false,
        pauseReason: todayAvailability?.pauseReason ?? null,
      };
    }),

  searchUsersByMobile: protectedProcedure
    .input(z.object({ mobile: z.string() }))
    .query(async ({ input }) => {
      const { mobile } = input;

      const users = await db
        .select({
          id: usersTable.id,
          name: usersTable.name,
          email: usersTable.email,
          mobile: mobileNumbersTable.mobile,
          age: userInfoTable.age,
          gender: userInfoTable.gender,
        })
        .from(usersTable)
        .leftJoin(userInfoTable, eq(usersTable.id, userInfoTable.userId))
        .leftJoin(
          mobileNumbersTable,
          eq(usersTable.mobileId, mobileNumbersTable.id)
        )
        .where(eq(mobileNumbersTable.mobile, mobile));

      return { users };
    }),

  getUserResponsibilities: protectedProcedure.query(async ({ ctx }) => {
    const userId = ctx.user?.userId;

    if (!userId) {
      throw new ApiError('User not authenticated', 401);
    }

    const hospitalAdmin = await db.query.hospitalEmployeesTable.findFirst({
      where: and(
        eq(hospitalEmployeesTable.userId, userId),
        eq(hospitalEmployeesTable.designation, DESIGNATIONS.HOSPITAL_ADMIN)
      ),
    });

    const secretaryFor = await db
      .select({ doctorId: doctorSecretariesTable.doctorId })
      .from(doctorSecretariesTable)
      .where(eq(doctorSecretariesTable.secretaryId, userId));

    return {
      hospitalAdminFor: hospitalAdmin ? hospitalAdmin.hospitalId : null,
      secretaryFor: secretaryFor.length > 0 ? secretaryFor.map((item) => item.doctorId) : [],
    };
  }),

  getPatientDetails: protectedProcedure
    .input(z.object({ patientId: z.number() }))
    .query(async ({ ctx, input }) => {
      const { patientId } = input;
      console.log({patientId})
      
      const requestingUserId = ctx.user?.userId;

      if (!requestingUserId) {
        throw new ApiError('User not authenticated', 401);
      }

      const hospitalEmployee = await db.query.hospitalEmployeesTable.findFirst({
        where: and(
          eq(hospitalEmployeesTable.userId, requestingUserId),
          eq(hospitalEmployeesTable.designation, DESIGNATIONS.HOSPITAL_ADMIN)
        ),
      });

      if (!hospitalEmployee) {
        throw new ApiError('Access denied: User is not a hospital admin', 403);
      }

      const patient = await db.query.usersTable.findFirst({
        where: eq(usersTable.id, patientId),
        with: {
          userInfo: true,
          roles: {
            with: {
              role: true,
            },
          },
        },
      });

      if (!patient || !patient.userInfo) {
        throw new ApiError('Patient not found', 404);
      }

      const isGeneralUser = patient.roles.some(
        (role) => role.role.name === ROLE_NAMES.GENERAL_USER
      );
      
      if (!isGeneralUser) {
        throw new ApiError('User is not a patient', 400);
      }

      const consultations = await db
        .select({
          id: tokenInfoTable.id,
          tokenDate: tokenInfoTable.tokenDate,
          doctorId: tokenInfoTable.doctorId,
          consultationNotes: tokenInfoTable.consultationNotes,
          doctorName: usersTable.name,
        })
        .from(tokenInfoTable)
        .innerJoin(usersTable, eq(tokenInfoTable.doctorId, usersTable.id))
        .innerJoin(
          hospitalEmployeesTable,
          and(
            eq(usersTable.id, hospitalEmployeesTable.userId),
            eq(
              hospitalEmployeesTable.hospitalId,
              hospitalEmployee.hospitalId
            )
          )
        )
        .where(eq(tokenInfoTable.userId, patientId))
        .orderBy(desc(tokenInfoTable.tokenDate));

      const consultationHistory = consultations.map((consultation) => ({
        date: consultation.tokenDate,
        doctorDetails: {
          id: consultation.doctorId,
          name: consultation.doctorName ?? 'Unknown Doctor',
        },
        notes: consultation.consultationNotes ?? 'No notes available',
      }));

      const lastConsultation =
        consultationHistory.length > 0
          ? consultationHistory[0].date
          : null;

      return {
        name: patient.name,
        age: patient.userInfo.age,
        gender: patient.userInfo.gender,
        last_consultation: lastConsultation,
        consultationHistory,
      };
    }),

  addBusinessUser: protectedProcedure
    .input(
      z.object({
        name: z.string(),
        username: z.string(),
        password: z.string(),
        role: z.string(),
        specializationIds: z.array(z.number()).optional(),
        consultationFee: z.number().optional(),
        dailyTokenCount: z.number().optional(),
        hospitalId: z.number().optional(),
        description: z.string().optional(),
        yearsOfExperience: z.number().optional(),
        profilePic: z
          .object({
            data: z.string(),
            mimeType: z.string(),
            fileName: z.string().optional(),
          })
          .optional(),
      })
    )
    .mutation(async ({ input }) => {
      const {
        name,
        username,
        password,
        role,
        specializationIds,
        consultationFee,
        dailyTokenCount,
        hospitalId,
        description,
        yearsOfExperience,
        profilePic,
      } = input;

      if (!name || !username || !password || !role) {
        throw new ApiError('Missing required fields', 400);
      }

      if (role === ROLE_NAMES.DOCTOR) {
        if (!specializationIds || !specializationIds.length) {
          throw new ApiError('Specializations are required for doctors', 400);
        }

        if (consultationFee === undefined) {
          throw new ApiError('Consultation fee is required for doctors', 400);
        }

        if (dailyTokenCount === undefined) {
          throw new ApiError('Daily token count is required for doctors', 400);
        }
      }

      const businessRoles = await roleManager.getBusinessRoles();
      const validRoles = businessRoles.map((r) => r.name);
      if (!validRoles.includes(role)) {
        throw new ApiError(
          `Invalid role. Must be one of: ${validRoles.join(', ')}`,
          400
        );
      }

      const existingUser = await db.query.usersTable.findFirst({
        where: eq(usersTable.username, username),
      });
      if (existingUser) {
        throw new ApiError('User with this username already exists', 409);
      }

      const saltRounds = 10;
      const hashedPassword = await bcrypt.hash(password, saltRounds);

      let profilePicUrl: string | null = null;
      if (profilePic) {
        const buffer = Buffer.from(profilePic.data, 'base64');
        profilePicUrl = await imageUploadS3(
          buffer,
          profilePic.mimeType,
          `profile-pics/${Date.now()}_${profilePic.fileName ?? 'business-user'}`
        );
      }

      const result = await db.transaction(async (tx) => {
        const [newUser] = await tx
          .insert(usersTable)
          .values({
            name,
            username,
            profilePicUrl,
          })
          .returning();

        await tx.insert(userInfoTable).values({
          userId: newUser.id,
          password: hashedPassword,
          isSuspended: false,
          activeTokenVersion: 1,
        });

        const roleInfo = await tx.query.roleInfoTable.findFirst({
          where: eq(roleInfoTable.name, role),
        });

        if (roleInfo) {
          await tx.insert(userRolesTable).values({
            userId: newUser.id,
            roleId: roleInfo.id,
            addDate: new Date().toISOString(),
          });
        }

        if (role === ROLE_NAMES.DOCTOR) {
          await tx.insert(doctorInfoTable).values({
            userId: newUser.id,
            consultationFee: consultationFee ?? null,
            dailyTokenCount: dailyTokenCount ?? null,
            description: description ?? null,
            yearsOfExperience: yearsOfExperience ?? null,
          });

          if (specializationIds && specializationIds.length > 0) {
            const specializationRecords = specializationIds.map((id) => ({
              doctorId: newUser.id,
              specializationId: id,
            }));
            await tx.insert(doctorSpecializationsTable).values(
              specializationRecords
            );
          }

          if (hospitalId) {
            await tx.insert(hospitalEmployeesTable).values({
              hospitalId,
              userId: newUser.id,
              designation: DESIGNATIONS.DOCTOR,
            });
          }
        }

        if (
          role === ROLE_NAMES.HOSPITAL_ADMIN &&
          hospitalId
        ) {
          await tx.insert(hospitalEmployeesTable).values({
            hospitalId,
            userId: newUser.id,
            designation: DESIGNATIONS.HOSPITAL_ADMIN,
          });
        }

        return {
          user: {
            id: newUser.id,
            name: newUser.name,
            username,
            role,
          },
          message: 'Business user created successfully',
        };
      });

      return result;
    }),

  updateUser: protectedProcedure
    .input(
      z.object({
        userId: z.number(),
        name: z.string().optional(),
        email: z.string().optional(),
        mobile: z.string().optional(),
        address: z.string().optional(),
        password: z.string().optional(),
        qualifications: z.string().optional(),
        specializationIds: z.array(z.number()).optional(),
        consultationFee: z.number().optional(),
        dailyTokenCount: z.number().optional(),
        description: z.string().optional(),
        yearsOfExperience: z.number().optional(),
        profilePic: z
          .object({
            data: z.string(),
            mimeType: z.string(),
            fileName: z.string().optional(),
          })
          .optional(),
      })
    )
    .mutation(async ({ input }) => {
      const {
        userId,
        name,
        email,
        mobile,
        address,
        password,
        qualifications,
        specializationIds,
        consultationFee,
        dailyTokenCount,
        description,
        yearsOfExperience,
        profilePic,
      } = input;

      const existingUser = await db.query.usersTable.findFirst({
        where: eq(usersTable.id, userId),
        with: {
          roles: {
            with: {
              role: true,
            },
          },
          mobileNumber: true,
          userInfo: true,
        },
      });

      if (!existingUser) {
        throw new ApiError('User not found', 404);
      }

      const emailChanged =
        email !== undefined &&
        email !== null &&
        email !== existingUser.email;
      const mobileChanged =
        mobile !== undefined &&
        mobile !== null &&
        mobile !== existingUser.mobileNumber?.mobile;

      if (emailChanged || mobileChanged) {
        const conflictConditions: any[] = [];
        if (emailChanged) {
          conflictConditions.push(eq(usersTable.email, email));
        }
        if (mobileChanged) {
          conflictConditions.push(eq(mobileNumbersTable.mobile, mobile));
        }

        if (conflictConditions.length > 0) {
          const conflictingUser = await db.query.usersTable.findFirst({
            where: (users) =>
              and(
                ne(users.id, userId),
                conflictConditions.length > 1
                  ? or(...conflictConditions)
                  : conflictConditions[0]
              ),
            with: {
              mobileNumber: true,
            },
          });

          if (conflictingUser) {
            throw new ApiError('Email or mobile number already in use', 409);
          }
        }
      }

      await db.transaction(async (tx) => {
        const updateData: Record<string, unknown> = {};

        if (name) updateData.name = name;
        if (email) updateData.email = email;
        if (address !== undefined) updateData.address = address;

        if (profilePic) {
          const buffer = Buffer.from(profilePic.data, 'base64');
          updateData.profilePicUrl = await imageUploadS3(
            buffer,
            profilePic.mimeType,
            `profile-pics/${Date.now()}_${profilePic.fileName ?? 'profile'}`
          );
        }

        if (Object.keys(updateData).length > 0) {
          await tx
            .update(usersTable)
            .set(updateData)
            .where(eq(usersTable.id, userId));
        }

        if (mobile && mobileChanged) {
          if (existingUser.mobileNumber) {
            await tx
              .update(mobileNumbersTable)
              .set({ mobile })
              .where(eq(mobileNumbersTable.id, existingUser.mobileNumber.id));
          } else {
            const [newMobile] = await tx
              .insert(mobileNumbersTable)
              .values({ mobile })
              .returning();

            await tx
              .update(usersTable)
              .set({ mobileId: newMobile.id })
              .where(eq(usersTable.id, userId));
          }
        }

        if (password) {
          const saltRounds = 10;
          const hashedPassword = await bcrypt.hash(password, saltRounds);
          await tx
            .update(userInfoTable)
            .set({
              password: hashedPassword,
              activeTokenVersion: existingUser.userInfo?.activeTokenVersion
                ? existingUser.userInfo.activeTokenVersion + 1
                : 1,
            })
            .where(eq(userInfoTable.userId, userId));
        }

        const isDoctor = existingUser.roles.some(
          (role) => role.role.name === ROLE_NAMES.DOCTOR
        );

        if (isDoctor) {
          const doctorInfo = await tx.query.doctorInfoTable.findFirst({
            where: eq(doctorInfoTable.userId, userId),
          });

          if (!doctorInfo) {
            throw new ApiError('Doctor information not found', 404);
          }

          const doctorUpdateFields: Record<string, unknown> = {};
          if (qualifications !== undefined) {
            doctorUpdateFields.qualifications = qualifications;
          }
          if (consultationFee !== undefined) {
            doctorUpdateFields.consultationFee = consultationFee;
          }
          if (dailyTokenCount !== undefined) {
            doctorUpdateFields.dailyTokenCount = dailyTokenCount;
          }
          if (description !== undefined) {
            doctorUpdateFields.description = description;
          }
          if (yearsOfExperience !== undefined) {
            doctorUpdateFields.yearsOfExperience = yearsOfExperience;
          }

          if (Object.keys(doctorUpdateFields).length > 0) {
            await tx
              .update(doctorInfoTable)
              .set(doctorUpdateFields)
              .where(eq(doctorInfoTable.id, doctorInfo.id));
          }

          if (
            specializationIds &&
            Array.isArray(specializationIds) &&
            specializationIds.length > 0
          ) {
            await tx
              .delete(doctorSpecializationsTable)
              .where(eq(doctorSpecializationsTable.doctorId, userId));

            const specializationRecords = specializationIds.map((id) => ({
              doctorId: userId,
              specializationId: id,
            }));
            await tx
              .insert(doctorSpecializationsTable)
              .values(specializationRecords);
          }
        }
      });

      return { message: 'User updated successfully' };
    }),

  getBusinessUsers: protectedProcedure.query(async () => {
    const businessRoles = await roleManager.getBusinessRoles();
    const businessRoleNames = businessRoles.map((role) => role.name);

    const users = await db.query.usersTable.findMany({
      with: {
        roles: {
          with: {
            role: true,
          },
        },
      },
    });

    return users
      .map((user) => {
        const roleName = user.roles[0]?.role.name ?? 'Unknown';
        return {
          id: user.id,
          name: user.name,
          username: user.username ?? '',
          joinDate: user.joinDate,
          role: roleName,
        };
      })
      .filter((user) => businessRoleNames.includes(user.role));
  }),

  getPotentialHospitalAdmins: protectedProcedure.query(async () => {
    const usersWithRoles = await db.query.usersTable.findMany({
      where: isNotNull(usersTable.username),
      with: {
        roles: {
          with: {
            role: true,
          },
        },
      },
    });

    const hospitalEmployees = await db.query.hospitalEmployeesTable.findMany();
    const employeeUserIds = new Set(
      hospitalEmployees.map((employee) => employee.userId)
    );

    const potentialAdmins = usersWithRoles
      .map((user) => ({
        id: user.id,
        name: user.name,
        username: user.username ?? '',
        roles: user.roles.map((userRole) => userRole.role.name),
      }))
      .filter(
        (user) =>
          user.roles.includes(ROLE_NAMES.HOSPITAL_ADMIN) &&
          !employeeUserIds.has(user.id)
      );

    return potentialAdmins;
  }),

  getPotentialDoctorEmployees: protectedProcedure.query(async () => {
    const usersWithRoles = await db.query.usersTable.findMany({
      where: isNotNull(usersTable.username),
      with: {
        roles: {
          with: {
            role: true,
          },
        },
      },
    });

    const hospitalEmployees = await db.query.hospitalEmployeesTable.findMany();
    const employeeUserIds = new Set(
      hospitalEmployees.map((employee) => employee.userId)
    );

    const potentialDoctors = usersWithRoles
      .map((user) => ({
        id: user.id,
        name: user.name,
        username: user.username ?? '',
        roles: user.roles.map((userRole) => userRole.role.name),
      }))
      .filter(
        (user) =>
          user.roles.includes(ROLE_NAMES.DOCTOR) &&
          !employeeUserIds.has(user.id)
      );

    return potentialDoctors;
  }),

  hasPushToken: protectedProcedure.query(async ({ ctx }) => {
    const userId = ctx.user?.userId;

    if (!userId) {
      throw new ApiError('User not authenticated', 401);
    }

    const pushToken = await db.query.notifCredsTable.findFirst({
      where: eq(notifCredsTable.userId, userId),
    });

    return { hasPushToken: !!pushToken };
  }),

  addPushToken: protectedProcedure
    .input(z.object({ pushToken: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.user?.userId;

      if (!userId) {
        throw new ApiError('User not authenticated', 401);
      }

      const { pushToken } = input;

      if (!pushToken) return;

      const existing = await db.query.notifCredsTable.findFirst({
        where: eq(notifCredsTable.userId, userId),
      });

      if (existing) {
        await db
          .update(notifCredsTable)
          .set({ pushToken, addedOn: new Date() })
          .where(eq(notifCredsTable.userId, userId));
      } else {
        await db.insert(notifCredsTable).values({ userId, pushToken });
      }

      return { message: 'Push token added successfully' };
    }),

  getUserUpcomingAppointments: protectedProcedure.query(async ({ ctx }) => {
    const userId = ctx.user?.userId;

    if (!userId) {
      throw new ApiError('User not authenticated', 401);
    }

    const appointments = await db
      .select({
        id: tokenInfoTable.id,
        tokenDate: tokenInfoTable.tokenDate,
        queueNum: tokenInfoTable.queueNum,
        doctorId: tokenInfoTable.doctorId,
        doctorName: usersTable.name,
        hospitalName: hospitalTable.name,
        status: tokenInfoTable.status,
      })
      .from(tokenInfoTable)
      .innerJoin(usersTable, eq(tokenInfoTable.doctorId, usersTable.id))
      .innerJoin(hospitalEmployeesTable, eq(usersTable.id, hospitalEmployeesTable.userId))
      .innerJoin(hospitalTable, eq(hospitalEmployeesTable.hospitalId, hospitalTable.id))
      .where(and(
        eq(tokenInfoTable.userId, userId),
        gte(tokenInfoTable.tokenDate, sql`CURRENT_DATE`),
        eq(tokenInfoTable.status, 'UPCOMING')
      ))
      .orderBy(tokenInfoTable.tokenDate, tokenInfoTable.queueNum);

    return { appointments };
  }),
});
