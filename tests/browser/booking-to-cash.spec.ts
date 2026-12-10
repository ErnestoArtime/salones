import "dotenv/config";
import pg from "pg";
import { DateTime } from "luxon";
import { test, expect } from "./fixtures";
// @ts-ignore shared fixture creates and removes isolated test salons
import { api, fixture } from "../helpers/finance-fixture.mjs";

test("reserva pública → agenda de recepción → cobro dividido en la sede y moneda correctas", async ({ page, browser }) => {
  test.setTimeout(90000);
  const db = new pg.Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await db.connect();
  let f: any;
  try {
    f = await fixture(db);
    const root = "/tenants/" + f.a.id;
    const today = DateTime.now().setZone("America/Havana").toISODate()!;
    const attendanceDate = DateTime.now().minus({ hours: 2 }).setZone("America/Havana").toISODate()!;
    const visitDate = DateTime.fromISO(today).plus({ days: 3 }).toISODate()!;
    const branch = (await db.query(
      "INSERT INTO salon.branches (tenant_id,name,timezone) VALUES ($1,'Sede Costa','America/Havana') RETURNING id", [f.a.id],
    )).rows[0].id;
    const service = await api(root + "/services", "POST", {
      name: "Peinado Costa QA", duration_minutes: 30, currency: "CUP", price_cents: 12030,
    }, f.owner.cookie);
    expect(service.status).toBe(201, JSON.stringify(service.data));
    const employee = await api(root + "/employees", "POST", {
      name: "Profesional Costa QA", branch_id: branch, service_ids: [service.data.id],
    }, f.owner.cookie);
    expect(employee.status).toBe(201, JSON.stringify(employee.data));
    await db.query(
      "INSERT INTO salon.schedules (tenant_id,employee_id,weekday,start_time,end_time) SELECT $1,$2,d,'09:00','17:00' FROM generate_series(1,7) AS d",
      [f.a.id, employee.data.id],
    );

    const context = await browser.newContext({ viewport: { width: 390, height: 820 } });
    try {
      const booking = await context.newPage();
      const base = process.env.TEST_WEB_URL ?? "http://localhost:8130";
      await booking.goto(new URL("/booking/?salon=" + f.a.slug, base).href);
      await booking.getByRole("button", { name: /Peinado Costa QA/ }).click();
      await booking.getByRole("button", { name: "Elegir horario" }).click();
      await booking.getByRole("combobox", { name: /Sede/ }).selectOption(branch);
      await booking.getByLabel("Fecha", { exact: true }).fill(visitDate);
      await booking.locator(".slot").first().click();
      await booking.getByRole("button", { name: "Continuar", exact: true }).click();
      await booking.getByLabel("Tu nombre").fill("Clienta Ficticia");
      await booking.getByLabel("Teléfono", { exact: true }).fill("55500001");
      await booking.getByRole("checkbox").check();
      await booking.getByRole("button", { name: "Confirmar mi cita" }).click();
      await expect(booking.getByRole("heading", { name: /Nos vemos pronto/ })).toBeVisible();
    } finally {
      await context.close();
    }

    const reservation = (await db.query(
      "SELECT id,status,source,branch_id,currency,price_cents FROM salon.appointments WHERE tenant_id=$1 AND service_id=$2",
      [f.a.id, service.data.id],
    )).rows[0];
    expect(reservation).toMatchObject({ status: "confirmed", source: "public", branch_id: branch, currency: "CUP", price_cents: 12030 });

    // Advance only the isolated appointment's clock so attendance can be recorded.
    // No production booking, customer contact, payment or provider call is made.
    await db.query(
      "UPDATE salon.appointments SET starts_at=now()-interval '2 hours',ends_at=now()-interval '1 hour 30 minutes',blocked_until=now()-interval '1 hour 30 minutes' WHERE tenant_id=$1 AND id=$2",
      [f.a.id, reservation.id],
    );
    // The normal pending list is limited to 100 older appointments. The exact
    // handoff must still include this newer appointment and never select a different one.
    await db.query(`INSERT INTO salon.appointments
      (tenant_id,branch_id,employee_id,customer_id,service_id,starts_at,ends_at,blocked_until,status,service_name,price_cents,currency,source,request_key,request_hash,cancellation_hash)
      SELECT a.tenant_id,a.branch_id,a.employee_id,a.customer_id,a.service_id,t,t+interval '30 minutes',t+interval '30 minutes',
        'completed','Saldo anterior QA',100,a.currency,'internal',gen_random_uuid(),'test','test'
      FROM salon.appointments a CROSS JOIN generate_series(now()-interval '32 days',now()-interval '32 days'+interval '99 hours',interval '1 hour') t
      WHERE a.tenant_id=$1 AND a.id=$2`, [f.a.id,reservation.id]);
    await page.setViewportSize({ width: 320, height: 780 });
    await page.goto("/");
    await page.getByLabel("Correo electrónico").fill(f.desk.email);
    await page.getByLabel("Contraseña", { exact: true }).fill(f.desk.password);
    await page.getByRole("button", { name: "Entrar", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Agenda", exact: true })).toBeVisible();
    const scope = page.locator(".workspace");
    await scope.getByRole("combobox", { name: /Sede/ }).selectOption(branch);
    await scope.locator('.date-switch input[type="date"]').fill(attendanceDate);
    await page.getByRole("button", { name: /Clienta Ficticia/ }).filter({ visible: true }).click();
    await page.getByRole("button", { name: "Completar", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: "Cita completada" })).toBeVisible();
    await page.getByRole("button", { name: "Ir a caja", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Caja", exact: true })).toBeVisible();
    await expect(page.getByRole("combobox", { name: /Sede/ })).toHaveValue(branch);
    await expect(page.getByRole("combobox", { name: /Moneda/ })).toHaveValue("CUP");
    await expect(page.getByLabel("Día de caja", { exact: true })).toHaveValue(today);
    await expect(page.getByRole("status").filter({ hasText: "Clienta Ficticia" })).toContainText("Abre la caja");
    await expect(page.getByRole("button", { name: "Comisiones", exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Abrir caja", exact: true }).click();
    const selection = page.getByRole("combobox", { name: "Cita completada", exact: true });
    await expect(selection).toHaveValue(reservation.id);
    await expect(page.getByLabel("Importe", { exact: true })).toHaveValue("120.30");
    await page.getByLabel("Importe", { exact: true }).fill("30.10");
    await page.getByRole("button", { name: "Registrar movimiento", exact: true }).click();
    await expect(selection).toHaveValue(reservation.id);
    await expect(page.getByLabel("Importe", { exact: true })).toHaveValue("90.20");
    await page.getByRole("combobox", { name: /Método de pago/ }).selectOption("transfer");
    await page.getByRole("button", { name: "Registrar movimiento", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: "Clienta Ficticia" })).toContainText("ya no tiene saldo pendiente");
    await expect(page.getByRole("button", { name: "Registrar movimiento", exact: true })).toBeDisabled();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
    const rows = (await db.query(
      "SELECT m.amount_cents,m.method,m.currency,d.branch_id FROM salon.money_entries m JOIN salon.cash_days d ON d.id=m.cash_day_id AND d.tenant_id=m.tenant_id WHERE m.tenant_id=$1 AND m.appointment_id=$2 ORDER BY m.created_at,m.id",
      [f.a.id, reservation.id],
    )).rows;
    expect(rows).toEqual([
      { amount_cents: 3010, method: "cash", currency: "CUP", branch_id: branch },
      { amount_cents: 9020, method: "transfer", currency: "CUP", branch_id: branch },
    ]);
  } finally {
    if (f) await f.cleanup();
    await db.end();
  }
});
