import { protectedProcedure, router } from "../trpc";
import { db } from "../../db/db_index";
import {
  usersTable,
  doctorInfoTable,
  hospitalEmployeesTable,
  hospitalTable,
  specializationsTable,
  doctorSpecializationsTable,
  mobileNumbersTable,
  doctorSecretariesTable,
} from "../../db/schema";
import { eq, and, sql, inArray } from "drizzle-orm";
import { ApiError } from "src/lib/api-error";
import { DESIGNATIONS } from "src/lib/const-strings";
import { Doctor } from "@commonTypes";

export const myDoctorsRouter = router({
  getMyDoctors: protectedProcedure.query(async ({ ctx }) => {
    const userId = ctx.user?.userId;

    // const userId = req.user?.userId;

    if (!userId) {
      throw new ApiError("User not authenticated", 401);
    }

    // First check if the user is a hospital admin
    const hospitalAdmin = await db.query.hospitalEmployeesTable.findFirst({
      where: (he) =>
        and(
          eq(he.userId, userId),
          eq(he.designation, DESIGNATIONS.HOSPITAL_ADMIN)
        ),
    });

    let doctors: Doctor[] = [];

    if (hospitalAdmin) {
      // User is a hospital admin, get all doctors in their hospital
      doctors = await db
        .select({
          id: usersTable.id,
          name: usersTable.name,
          username: usersTable.username,
          email: usersTable.email,
          // mobile: mobileNumbersTable.mobile,
          doctorInfo: {
            id: doctorInfoTable.id,
            qualifications: doctorInfoTable.qualifications,
            dailyTokenCount: doctorInfoTable.dailyTokenCount,
            consultationFee: doctorInfoTable.consultationFee,
          },
          qualifications: doctorInfoTable.qualifications,
          specializations: sql<
            Array<{ id: number; name: string; description: string | null }>
          >`
                            (SELECT json_agg(json_build_object(
                                'id', ${specializationsTable.id},
                                'name', ${specializationsTable.name},
                                'description', ${specializationsTable.description}
                            ))
                            FROM ${doctorSpecializationsTable}
                            JOIN ${specializationsTable} ON ${doctorSpecializationsTable.specializationId} = ${specializationsTable.id}
                            WHERE ${doctorSpecializationsTable.doctorId} = ${usersTable.id}
                            GROUP BY ${doctorSpecializationsTable.doctorId})`,
        })
        .from(usersTable)
        .innerJoin(doctorInfoTable, eq(doctorInfoTable.userId, usersTable.id))
        .leftJoin(
          mobileNumbersTable,
          eq(mobileNumbersTable.id, usersTable.mobileId)
        )
        .innerJoin(
          hospitalEmployeesTable,
          eq(hospitalEmployeesTable.userId, usersTable.id)
        )
        .where(eq(hospitalEmployeesTable.hospitalId, hospitalAdmin.hospitalId));
    } else {
      // Check if the user is a secretary for any doctors
      const secretaryFor = await db
        .select({ doctorId: doctorSecretariesTable.doctorId })
        .from(doctorSecretariesTable)
        .where(eq(doctorSecretariesTable.secretaryId, userId));

      if (secretaryFor.length > 0) {
        const doctorIds = secretaryFor.map((item) => item.doctorId);

        // User is a secretary, get all doctors they are secretary for
        doctors = await db
          .select({
            id: usersTable.id,
            name: usersTable.name,
            username: usersTable.username,
            email: usersTable.email,
            mobile: mobileNumbersTable.mobile,
            qualifications: doctorInfoTable.qualifications,
            doctorInfo: {
              id: doctorInfoTable.id,
              qualifications: doctorInfoTable.qualifications,
              dailyTokenCount: doctorInfoTable.dailyTokenCount,
              consultationFee: doctorInfoTable.consultationFee,
            },
            specializations: sql<
              Array<{ id: number; name: string; description: string | null }>
            >`
                                (SELECT json_agg(json_build_object(
                                    'id', ${specializationsTable.id},
                                    'name', ${specializationsTable.name},
                                    'description', ${specializationsTable.description}
                                ))
                                FROM ${doctorSpecializationsTable}
                                JOIN ${specializationsTable} ON ${doctorSpecializationsTable.specializationId} = ${specializationsTable.id}
                                WHERE ${doctorSpecializationsTable.doctorId} = ${usersTable.id}
                                GROUP BY ${doctorSpecializationsTable.doctorId})`,
          })
          .from(usersTable)
          .innerJoin(doctorInfoTable, eq(doctorInfoTable.userId, usersTable.id))
          .innerJoin(
            mobileNumbersTable,
            eq(mobileNumbersTable.id, usersTable.mobileId)
          )
          .where(inArray(usersTable.id, doctorIds));
      }
    }

    return doctors;
  }),
});
