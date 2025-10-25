import { z } from 'zod';
import { publicProcedure, protectedProcedure, router } from '../trpc';
import { db } from '../../db/db_index';
import {
  hospitalTable,
  hospitalEmployeesTable,
  usersTable,
  doctorInfoTable,
  doctorAvailabilityTable,
  doctorSpecializationsTable,
  specializationsTable,
} from '../../db/schema';
import {
  eq,
  and,
  sql,
  inArray,
  isNotNull,
} from 'drizzle-orm';
import { ApiError } from '../../lib/api-error';
import { DESIGNATIONS } from 'src/lib/const-strings';
import {
  imageUploadS3,
  generateSignedUrlsFromS3Urls,
  getOriginalUrlFromSignedUrl,
} from '../../lib/s3-client';
import { ROLE_NAMES } from '../../lib/roles-manager';

type UploadImageInput = {
  data: string;
  mimeType: string;
  fileName?: string;
};

const decodeUploadImages = async (
  images?: UploadImageInput[]
): Promise<string[]> => {
  if (!images || images.length === 0) {
    return [];
  }

  const uploadResults = await Promise.all(
    images.map(async (image, index) => {
      const buffer = Buffer.from(image.data, 'base64');
      const key = `hospital-images/${Date.now()}-${index}`;
      return imageUploadS3(buffer, image.mimeType, key);
    })
  );

  return uploadResults;
};

export const hospitalRouter = router({
  getHospitals: publicProcedure.query(async () => {
    const hospitals = await db.query.hospitalTable.findMany();
    return {
      hospitals,
      count: hospitals.length,
    };
  }),

  getHospitalById: publicProcedure
    .input(z.object({ hospitalId: z.number() }))
    .query(async ({ input }) => {
      const { hospitalId } = input;

      const hospital = await db.query.hospitalTable.findFirst({
        where: eq(hospitalTable.id, hospitalId),
      });

      if (!hospital) {
        throw new ApiError('Hospital not found', 404);
      }

      const hospitalDoctors = await db
        .select({ userId: usersTable.id })
        .from(hospitalEmployeesTable)
        .innerJoin(usersTable, eq(hospitalEmployeesTable.userId, usersTable.id))
        .where(
          and(
            eq(hospitalEmployeesTable.hospitalId, hospitalId),
            eq(hospitalEmployeesTable.designation, DESIGNATIONS.DOCTOR)
          )
        );

      let specializations: {
        id: number;
        name: string;
        description: string | null;
      }[] = [];

      if (hospitalDoctors.length > 0) {
        const doctorIds = hospitalDoctors.map((doctor) => doctor.userId);
        specializations = await db
          .selectDistinct({
            id: specializationsTable.id,
            name: specializationsTable.name,
            description: specializationsTable.description,
          })
          .from(doctorSpecializationsTable)
          .innerJoin(
            specializationsTable,
            eq(
              doctorSpecializationsTable.specializationId,
              specializationsTable.id
            )
          )
          .where(
            sql`${doctorSpecializationsTable.doctorId} IN (${sql.join(
              doctorIds,
              sql`, `
            )})`
          );
      }

      let signedImageUrls: string[] = [];
      if (hospital.hospitalImages) {
        const imageUrls = hospital.hospitalImages
          .split(',')
          .map((url) => url.trim())
          .filter(Boolean);
        signedImageUrls = await generateSignedUrlsFromS3Urls(imageUrls);
      }

      return {
        hospital: {
          ...hospital,
          hospitalImages: signedImageUrls,
          specializations,
        },
      };
    }),

  createHospital: protectedProcedure
    .input(
      z.object({
        name: z.string(),
        description: z.string().optional(),
        address: z.string(),
        adminId: z.number().optional(),
        hospitalImages: z.array(
          z.object({
            data: z.string(),
            mimeType: z.string(),
            fileName: z.string().optional(),
          })
        ).optional(),
      })
    )
    .mutation(async ({ input }) => {
      const { name, description, address, adminId, hospitalImages } = input;

      if (!name || !address) {
        throw new ApiError('Name and address are required', 400);
      }

      const uploadedImageUrls = await decodeUploadImages(hospitalImages);

      const result = await db.transaction(async (tx) => {
        const [newHospital] = await tx
          .insert(hospitalTable)
          .values({
            name,
            description: description ?? null,
            address,
            hospitalImages: uploadedImageUrls.join(','),
          })
          .returning();

        if (adminId) {
          await tx.insert(hospitalEmployeesTable).values({
            hospitalId: newHospital.id,
            userId: adminId,
            designation: DESIGNATIONS.HOSPITAL_ADMIN,
          });
        }

        return {
          hospital: newHospital,
          message: 'Hospital created successfully',
        };
      });

      return result;
    }),

  updateHospital: protectedProcedure
    .input(
      z.object({
        hospitalId: z.number(),
        name: z.string(),
        description: z.string().optional(),
        address: z.string(),
        adminsToAdd: z.array(z.number()).optional(),
        adminsToRemove: z.array(z.number()).optional(),
        doctorsToAdd: z.array(z.number()).optional(),
        doctorsToRemove: z.array(z.number()).optional(),
        imagesToRemove: z.array(z.string()).optional(),
        hospitalImages: z.array(
          z.object({
            data: z.string(),
            mimeType: z.string(),
            fileName: z.string().optional(),
          })
        ).optional(),
      })
    )
    .mutation(async ({ input }) => {
      const {
        hospitalId,
        name,
        description,
        address,
        adminsToAdd,
        adminsToRemove,
        doctorsToAdd,
        doctorsToRemove,
        imagesToRemove,
        hospitalImages,
      } = input;

      if (!name || !address) {
        throw new ApiError('Name and address are required', 400);
      }

      const existingHospital = await db.query.hospitalTable.findFirst({
        where: eq(hospitalTable.id, hospitalId),
      });

      if (!existingHospital) {
        throw new ApiError('Hospital not found', 404);
      }

      const uploadedImageUrls = await decodeUploadImages(hospitalImages);

      let existingImageUrls: string[] = [];
      if (existingHospital.hospitalImages) {
        existingImageUrls = existingHospital.hospitalImages
          .split(',')
          .map((url) => url.trim())
          .filter(Boolean);
      }

      if (imagesToRemove && imagesToRemove.length > 0) {
        const originalUrls = imagesToRemove.map((item) =>
          getOriginalUrlFromSignedUrl(item)
        );
        existingImageUrls = existingImageUrls.filter(
          (url) => !originalUrls.includes(url)
        );
      }

      const newImageList = [...existingImageUrls, ...uploadedImageUrls];

      await db.transaction(async (tx) => {
        await tx
          .update(hospitalTable)
          .set({
            name,
            description: description ?? null,
            address,
            hospitalImages: newImageList.join(','),
          })
          .where(eq(hospitalTable.id, hospitalId));

        if (adminsToRemove && adminsToRemove.length > 0) {
          await tx
            .delete(hospitalEmployeesTable)
            .where(
              and(
                eq(hospitalEmployeesTable.hospitalId, hospitalId),
                eq(
                  hospitalEmployeesTable.designation,
                  DESIGNATIONS.HOSPITAL_ADMIN
                ),
                inArray(hospitalEmployeesTable.userId, adminsToRemove)
              )
            );
        }

        if (adminsToAdd && adminsToAdd.length > 0) {
          const adminRecords = adminsToAdd.map((adminId) => ({
            hospitalId,
            userId: adminId,
            designation: DESIGNATIONS.HOSPITAL_ADMIN,
          }));
          await tx.insert(hospitalEmployeesTable).values(adminRecords);
        }

        if (doctorsToRemove && doctorsToRemove.length > 0) {
          await tx
            .delete(hospitalEmployeesTable)
            .where(
              and(
                eq(hospitalEmployeesTable.hospitalId, hospitalId),
                eq(hospitalEmployeesTable.designation, DESIGNATIONS.DOCTOR),
                inArray(hospitalEmployeesTable.userId, doctorsToRemove)
              )
            );
        }

        if (doctorsToAdd && doctorsToAdd.length > 0) {
          const doctorRecords = doctorsToAdd.map((doctorId) => ({
            hospitalId,
            userId: doctorId,
            designation: DESIGNATIONS.DOCTOR,
          }));
          await tx.insert(hospitalEmployeesTable).values(doctorRecords);
        }
      });

      return { message: 'Hospital updated successfully' };
    }),

  deleteHospital: protectedProcedure
    .input(z.object({ hospitalId: z.number() }))
    .mutation(async ({ input }) => {
      const { hospitalId } = input;

      const [deletedHospital] = await db
        .delete(hospitalTable)
        .where(eq(hospitalTable.id, hospitalId))
        .returning();

      if (!deletedHospital) {
        throw new ApiError('Hospital not found', 404);
      }

      return { message: 'Hospital deleted successfully' };
    }),

  getHospitalAdminDashboard: protectedProcedure
    .input(z.object({ hospitalId: z.number() }))
    .query(async ({ input }) => {
      const { hospitalId } = input;
      const currentDate = new Date().toISOString().split('T')[0];

      const hospital = await db.query.hospitalTable.findFirst({
        where: eq(hospitalTable.id, hospitalId),
      });
      if (!hospital) {
        throw new ApiError('Hospital not found', 404);
      }

      const hospitalDoctors = await db
        .select({
          id: usersTable.id,
          name: usersTable.name,
          profilePicUrl: usersTable.profilePicUrl,
          qualifications: doctorInfoTable.qualifications,
          dailyTokenCount: doctorInfoTable.dailyTokenCount,
          consultationFee: doctorInfoTable.consultationFee,
        })
        .from(hospitalEmployeesTable)
        .innerJoin(usersTable, eq(hospitalEmployeesTable.userId, usersTable.id))
        .innerJoin(doctorInfoTable, eq(usersTable.id, doctorInfoTable.userId))
        .where(eq(hospitalEmployeesTable.hospitalId, hospitalId));

      const hospitalAdmins = await db
        .select({
          id: usersTable.id,
          name: usersTable.name,
          profilePicUrl: usersTable.profilePicUrl,
        })
        .from(hospitalEmployeesTable)
        .innerJoin(usersTable, eq(hospitalEmployeesTable.userId, usersTable.id))
        .where(
          and(
            eq(hospitalEmployeesTable.hospitalId, hospitalId),
            eq(hospitalEmployeesTable.designation, DESIGNATIONS.HOSPITAL_ADMIN)
          )
        );

      const doctorIds = hospitalDoctors.map((doctor) => doctor.id);
      if (doctorIds.length === 0) {
        return {
          hospital: {
            id: hospital.id,
            name: hospital.name,
            address: hospital.address,
            description: hospital.description,
          },
          doctors: [],
          admins: hospitalAdmins,
          currentDate,
          totalDoctors: 0,
          totalAppointmentsToday: 0,
          totalConsultationsDone: 0,
        };
      }

      const doctorAvailabilities = await db
        .select()
        .from(doctorAvailabilityTable)
        .where(
          and(
            sql`${doctorAvailabilityTable.doctorId} IN (${sql.join(
              doctorIds,
              sql`, `
            )})`,
            eq(doctorAvailabilityTable.date, currentDate)
          )
        );

      const doctorsWithDetails = hospitalDoctors.map((doctor) => {
        const availability =
          doctorAvailabilities.find(
            (avail) => avail.doctorId === doctor.id
          ) ?? {
            totalTokenCount: doctor.dailyTokenCount,
            filledTokenCount: 0,
            consultationsDone: 0,
            isStopped: false,
          };

        return {
          id: doctor.id,
          name: doctor.name,
          profilePicUrl: doctor.profilePicUrl,
          qualifications: doctor.qualifications,
          consultationFee: doctor.consultationFee,
          tokensIssuedToday: availability.filledTokenCount,
          totalTokenCount: availability.totalTokenCount,
          consultationsDone: availability.consultationsDone,
          currentConsultationNumber: availability.consultationsDone,
          isAvailable: !availability.isStopped,
          availableTokens:
            availability.totalTokenCount - availability.filledTokenCount,
        };
      });

      return {
        hospital: {
          id: hospital.id,
          name: hospital.name,
          address: hospital.address,
          description: hospital.description,
        },
        doctors: doctorsWithDetails,
        admins: hospitalAdmins,
        currentDate,
        totalDoctors: doctorsWithDetails.length,
        totalAppointmentsToday: doctorsWithDetails.reduce(
          (acc, doc) => acc + doc.tokensIssuedToday,
          0
        ),
        totalConsultationsDone: doctorsWithDetails.reduce(
          (acc, doc) => acc + doc.consultationsDone,
          0
        ),
      };
    }),

  getHospitalDoctors: publicProcedure
    .input(z.object({ hospitalId: z.number() }))
    .query(async ({ input }) => {
      const { hospitalId } = input;

      const doctors = await db
        .select({
          id: usersTable.id,
          name: usersTable.name,
          profilePicUrl: usersTable.profilePicUrl,
          qualifications: doctorInfoTable.qualifications,
        })
        .from(hospitalEmployeesTable)
        .innerJoin(usersTable, eq(hospitalEmployeesTable.userId, usersTable.id))
        .innerJoin(doctorInfoTable, eq(usersTable.id, doctorInfoTable.userId))
        .where(
          and(
            eq(hospitalEmployeesTable.hospitalId, hospitalId),
            eq(hospitalEmployeesTable.designation, DESIGNATIONS.DOCTOR)
          )
        );

      const doctorIds = doctors.map((doctor) => doctor.id);
      let specializationsByDoctor: Record<
        number,
        { id: number; name: string; description: string | null }[]
      > = {};

      if (doctorIds.length > 0) {
        const doctorSpecializations = await db
          .select({
            doctorId: doctorSpecializationsTable.doctorId,
            specializationId: doctorSpecializationsTable.specializationId,
            name: specializationsTable.name,
            description: specializationsTable.description,
          })
          .from(doctorSpecializationsTable)
          .innerJoin(
            specializationsTable,
            eq(
              doctorSpecializationsTable.specializationId,
              specializationsTable.id
            )
          )
          .where(
            sql`${doctorSpecializationsTable.doctorId} IN (${sql.join(
              doctorIds,
              sql`, `
            )})`
          );

        specializationsByDoctor = doctorSpecializations.reduce(
          (acc, specialization) => {
            if (!acc[specialization.doctorId]) {
              acc[specialization.doctorId] = [];
            }
            acc[specialization.doctorId].push({
              id: specialization.specializationId,
              name: specialization.name,
              description: specialization.description,
            });
            return acc;
          },
          {} as Record<
            number,
            { id: number; name: string; description: string | null }[]
          >
        );
      }

      return {
        doctors: doctors.map((doctor) => ({
          ...doctor,
          specializations: specializationsByDoctor[doctor.id] ?? [],
        })),
      };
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
        roles: user.roles.map((role) => role.role.name),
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
        roles: user.roles.map((role) => role.role.name),
      }))
      .filter(
        (user) =>
          user.roles.includes(ROLE_NAMES.DOCTOR) &&
          !employeeUserIds.has(user.id)
      );

    return potentialDoctors;
  }),
});
