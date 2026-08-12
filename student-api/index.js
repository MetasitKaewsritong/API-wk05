require("dotenv").config();

const express = require("express");
const helmet = require("helmet");
const cors = require("cors");
const morgan = require("morgan");
const { graphqlHTTP } = require("express-graphql");

const schema = require("./schema");
const root = require("./resolvers");
const pool = require("./db");

const app = express();
const PORT = process.env.PORT || 3000;

// แบบฝึกหัดต่อยอดที่ 1: บังคับให้คำขอที่มี body ต้องเป็น application/json เท่านั้น
function requireJson(req, res, next) {
  const methodsWithBody = ["POST", "PUT", "PATCH"];
  if (
    methodsWithBody.includes(req.method) &&
    req.headers["content-type"] !== "application/json"
  ) {
    return res.status(415).json({
      error: {
        code: "UNSUPPORTED_MEDIA_TYPE",
        message: "กรุณาส่งข้อมูลในรูปแบบ application/json",
      },
    });
  }
  next();
}

// ลำดับ middleware มีความสำคัญ: security header → CORS → logger → body parser
// (ลำดับนี้ต่างจากแผนภาพตัวอย่างในหัวข้อ 1.2 ของ wk04.md ซึ่งวาง Logger ไว้ก่อน Helmet
// ทั้งสองลำดับใช้ได้ ตราบใดที่ Error-Handling Middleware ยังอยู่ท้ายสุดเสมอ)
app.use(helmet());
app.use(
  cors({
    origin: process.env.ALLOWED_ORIGIN,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
  }),
);
app.use(morgan("dev"));
app.use(express.json({ limit: "10kb" }));

// GraphQL endpoint จากสัปดาห์ที่ 3 (ไม่ผ่าน requireJson เพื่อให้หน้า GraphiQL ยังเปิดได้)
app.use(
  "/graphql",
  graphqlHTTP({
    schema: schema,
    rootValue: root,
    graphiql: true, // เปิดใช้งานหน้าทดสอบ GraphiQL ผ่านเบราว์เซอร์
  }),
);

app.get("/health", (req, res) => {
  res.status(200).json({ message: "Student API is ready to use!" });
});

app.use("/api/v1", requireJson);

// ===== สัปดาห์ที่ 5: Route ที่ query จาก MySQL จริง (แทนข้อมูล in-memory เดิม) =====

// 1. GET: ดึงรายการนักศึกษาทั้งหมด
app.get("/api/v1/students", async (req, res, next) => {
  try {
    const [rows] = await pool.query("SELECT * FROM students");
    res.status(200).json({ message: "สำเร็จ", data: rows });
  } catch (err) {
    next(err);
  }
});

// 2. GET: ดึงข้อมูลนักศึกษารายบุคคลตาม id
app.get("/api/v1/students/:id", async (req, res, next) => {
  try {
    // เครื่องหมาย ? คือ Parameterized Query — ค่าจะถูกส่งแยกจากคำสั่ง SQL
    // ทำให้ผู้ใช้ไม่สามารถแทรกคำสั่ง SQL เข้ามาได้ (ป้องกัน SQL Injection)
    const [rows] = await pool.query("SELECT * FROM students WHERE id = ?", [
      req.params.id,
    ]);

    if (rows.length === 0) {
      return res.status(404).json({
        error: { code: "NOT_FOUND", message: "ไม่พบข้อมูลนักศึกษา" },
      });
    }

    res.status(200).json({ message: "สำเร็จ", data: rows[0] });
  } catch (err) {
    next(err);
  }
});

// 3. POST: เพิ่มข้อมูลนักศึกษาใหม่
app.post("/api/v1/students", async (req, res, next) => {
  const { name, major, email } = req.body;

  if (!name || !major || !email) {
    return res.status(400).json({
      error: { code: "VALIDATION_ERROR", message: "กรุณาระบุข้อมูลให้ครบถ้วน" },
    });
  }

  try {
    const [result] = await pool.query(
      "INSERT INTO students (name, major, email) VALUES (?, ?, ?)",
      [name, major, email],
    );
    res.status(201).json({
      message: "เพิ่มข้อมูลสำเร็จ",
      data: { id: result.insertId, name, major, email },
    });
  } catch (err) {
    // ไม่ต้องเช็คอีเมลซ้ำเองอีกต่อไป ปล่อยให้ UNIQUE constraint ของฐานข้อมูลจัดการ
    if (err.code === "ER_DUP_ENTRY") {
      return res.status(409).json({
        error: { code: "DUPLICATE_EMAIL", message: "อีเมลนี้มีอยู่ในระบบแล้ว" },
      });
    }
    next(err);
  }
});

// 4. POST: ลงทะเบียนเรียน — ต้องเพิ่มระเบียนและตัดที่นั่ง "สำเร็จพร้อมกันทั้งคู่" เท่านั้น
app.post("/api/v1/students/:id/enrollments", async (req, res, next) => {
  const studentId = req.params.id;
  const { courseId } = req.body;
  // ต้องยืมการเชื่อมต่อ "เส้นเดียว" ออกมาจาก pool เพราะทุกคำสั่งใน transaction
  // ต้องวิ่งผ่านการเชื่อมต่อเดียวกัน (ถ้าใช้ pool.query ตรง ๆ อาจได้คนละเส้น)
  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();

    // FOR UPDATE = ล็อกแถวนี้ไว้จนกว่า transaction จะจบ
    // กันกรณีมีคนลงทะเบียนพร้อมกันแล้วอ่านจำนวนที่นั่งค่าเดียวกันไปทั้งคู่
    const [courseRows] = await connection.query(
      "SELECT * FROM courses WHERE id = ? FOR UPDATE",
      [courseId],
    );

    if (courseRows.length === 0) {
      await connection.rollback();
      return res.status(404).json({
        error: { code: "COURSE_NOT_FOUND", message: "ไม่พบรายวิชาที่ระบุ" },
      });
    }

    if (courseRows[0].seat_available <= 0) {
      await connection.rollback();
      return res.status(409).json({
        error: { code: "SEAT_FULL", message: "ที่นั่งเต็มแล้ว" },
      });
    }

    await connection.query(
      "INSERT INTO enrollments (student_id, course_id) VALUES (?, ?)",
      [studentId, courseId],
    );

    await connection.query(
      "UPDATE courses SET seat_available = seat_available - 1 WHERE id = ?",
      [courseId],
    );

    // commit เท่านั้นที่ทำให้การเปลี่ยนแปลงถูกบันทึกจริง
    await connection.commit();
    res.status(201).json({ message: "ลงทะเบียนสำเร็จ" });
  } catch (err) {
    // เกิดข้อผิดพลาดกลางทาง → ย้อนทุกอย่างกลับเหมือนไม่เคยทำ (Atomicity)
    await connection.rollback();
    if (err.code === "ER_DUP_ENTRY") {
      return res.status(409).json({
        error: {
          code: "ALREADY_ENROLLED",
          message: "นักศึกษาลงทะเบียนรายวิชานี้ไปแล้ว",
        },
      });
    }
    next(err);
  } finally {
    // ต้องคืนการเชื่อมต่อกลับ pool เสมอ ไม่ว่าจะสำเร็จหรือพัง
    connection.release();
  }
});

// ===== ส่วนต่อยอด =====

// แบบฝึกหัดที่ 1: ดึงรายวิชาที่นักศึกษาลงทะเบียน ด้วย JOIN เพียง query เดียว
app.get("/api/v1/students/:id/courses", async (req, res, next) => {
  try {
    // JOIN รวมสองตารางในคำสั่งเดียว ต่างจากสัปดาห์ที่ 2 ที่ต้องวนหาใน array หลายรอบ
    const [rows] = await pool.query(
      `SELECT courses.* FROM courses
       JOIN enrollments ON courses.id = enrollments.course_id
       WHERE enrollments.student_id = ?`,
      [req.params.id],
    );
    res.status(200).json({ message: "สำเร็จ", data: rows });
  } catch (err) {
    next(err);
  }
});

// แบบฝึกหัดที่ 2: route ทดลอง "แบบไม่ใช้ transaction" เพื่อเปรียบเทียบให้เห็นความเสี่ยง
//
// คำอธิบายผลกระทบเมื่อเกิดข้อผิดพลาดระหว่าง INSERT กับ UPDATE:
// route นี้ยิงคำสั่ง 2 คำสั่งแยกกันโดยไม่มีอะไรผูกไว้ด้วยกัน ทั้งสองคำสั่งจึงถูก
// บันทึกลงฐานข้อมูลทันทีที่รันสำเร็จ (auto-commit) หากคำสั่ง INSERT สำเร็จแล้ว
// เกิดข้อผิดพลาดก่อนที่ UPDATE จะทำงานเสร็จ เช่น เซิร์ฟเวอร์ล่ม ไฟดับ การเชื่อมต่อ
// ฐานข้อมูลหลุด หรือโค้ดเกิด exception ผลลัพธ์คือระเบียนการลงทะเบียนถูกเพิ่มไปแล้ว
// แต่ seat_available ไม่ถูกลด ฐานข้อมูลจะค้างอยู่ในสภาวะที่ข้อมูลขัดแย้งกันเอง
// (data inconsistency) คือ "มีคนลงทะเบียนแล้วแต่จำนวนที่นั่งยังไม่ถูกตัด" ทำให้
// จำนวนที่นั่งคงเหลือมากกว่าความเป็นจริง และมีนักศึกษาลงทะเบียนเกินจำนวนที่นั่งได้
// ที่ร้ายกว่านั้นคือระบบไม่มีทางย้อนกลับได้เอง ต้องให้คนเข้าไปไล่แก้ข้อมูลทีหลัง
// ต่างจากข้อ 3.3 ที่ใช้ transaction ซึ่งจะ rollback ทุกอย่างกลับให้อัตโนมัติ
app.post("/api/v1/students/:id/enrollments-unsafe", async (req, res, next) => {
  const studentId = req.params.id;
  const { courseId } = req.body;

  try {
    const [courseRows] = await pool.query("SELECT * FROM courses WHERE id = ?", [
      courseId,
    ]);

    if (courseRows.length === 0) {
      return res.status(404).json({
        error: { code: "COURSE_NOT_FOUND", message: "ไม่พบรายวิชาที่ระบุ" },
      });
    }

    if (courseRows[0].seat_available <= 0) {
      return res.status(409).json({
        error: { code: "SEAT_FULL", message: "ที่นั่งเต็มแล้ว" },
      });
    }

    // จุดเสี่ยง: ถ้าเกิดข้อผิดพลาดหลังจากบรรทัดนี้ INSERT จะค้างอยู่ในฐานข้อมูลถาวร
    await pool.query(
      "INSERT INTO enrollments (student_id, course_id) VALUES (?, ?)",
      [studentId, courseId],
    );

    await pool.query(
      "UPDATE courses SET seat_available = seat_available - 1 WHERE id = ?",
      [courseId],
    );

    res.status(201).json({ message: "ลงทะเบียนสำเร็จ (ไม่ใช้ transaction)" });
  } catch (err) {
    // ไม่มี rollback ให้เรียก สิ่งที่เขียนลงไปแล้วจะค้างอยู่อย่างนั้น
    if (err.code === "ER_DUP_ENTRY") {
      return res.status(409).json({
        error: {
          code: "ALREADY_ENROLLED",
          message: "นักศึกษาลงทะเบียนรายวิชานี้ไปแล้ว",
        },
      });
    }
    next(err);
  }
});

// แบบฝึกหัดที่ 3: ยกเลิกการลงทะเบียน — ลบระเบียนและคืนที่นั่ง +1 ต้องสำเร็จพร้อมกัน
app.delete(
  "/api/v1/students/:id/enrollments/:courseId",
  async (req, res, next) => {
    const { id: studentId, courseId } = req.params;
    const connection = await pool.getConnection();

    try {
      await connection.beginTransaction();

      const [result] = await connection.query(
        "DELETE FROM enrollments WHERE student_id = ? AND course_id = ?",
        [studentId, courseId],
      );

      // affectedRows = 0 แปลว่าไม่มีระเบียนให้ลบ ต้องไม่คืนที่นั่งให้วิชานั้น
      if (result.affectedRows === 0) {
        await connection.rollback();
        return res.status(404).json({
          error: {
            code: "ENROLLMENT_NOT_FOUND",
            message: "ไม่พบการลงทะเบียนที่ระบุ",
          },
        });
      }

      await connection.query(
        "UPDATE courses SET seat_available = seat_available + 1 WHERE id = ?",
        [courseId],
      );

      await connection.commit();
      res.status(200).json({ message: "ยกเลิกการลงทะเบียนสำเร็จ" });
    } catch (err) {
      await connection.rollback();
      next(err);
    } finally {
      connection.release();
    }
  },
);

// 404: ไม่พบ route ที่ร้องขอ (ต้องอยู่หลัง route ทั้งหมด)
app.use((req, res) => {
  res.status(404).json({
    error: { code: "ROUTE_NOT_FOUND", message: "ไม่พบเส้นทางที่ร้องขอ" },
  });
});

// Error-handling middleware (ต้องมีพารามิเตอร์ 4 ตัวเสมอ)
app.use((err, req, res, next) => {
  console.error(err.stack);
  // ใช้ err.status/err.statusCode หากมี (เช่น PayloadTooLargeError จาก express.json ที่ส่งมาเป็น 413)
  // เพื่อไม่ให้ error ที่มีรหัสสถานะของตัวเองถูกกลบด้วย 500 เสมอไป
  const statusCode = err.status || err.statusCode || 500;
  res.status(statusCode).json({
    error: {
      code: statusCode === 500 ? "INTERNAL_SERVER_ERROR" : err.type || "ERROR",
      message:
        statusCode === 500
          ? "เกิดข้อผิดพลาดที่ไม่คาดคิดภายในระบบ"
          : err.message,
    },
  });
});

app.listen(PORT, () => {
  console.log(`Server กำลังทำงานที่พอร์ต ${PORT} (${process.env.NODE_ENV})`);
});
