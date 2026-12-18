// Invented aging payloads shaped like QuickBooks Online report JSON: a Header
// with the as-of date in Option, Columns with ColKey metadata, entity rows as
// bare ColData, a parent customer as a Section, and a GrandTotal Summary row.

const money = (title: string, key: string) => ({
  ColTitle: title,
  ColType: "Money",
  MetaData: [{ Name: "ColKey", Value: key }],
});

export const AR_SUMMARY = {
  Header: {
    ReportName: "AgedReceivables",
    StartPeriod: "2026-06-30",
    EndPeriod: "2026-06-30",
    Option: [{ Name: "report_date", Value: "2026-06-30" }, { Name: "NoReportData", Value: "false" }],
  },
  Columns: {
    Column: [
      { ColTitle: "", ColType: "Customer" },
      money("Current", "current"),
      money("1 - 30", "0"),
      money("31 - 60", "1"),
      money("61 - 90", "2"),
      money("91 and over", "3"),
      money("Total", "total"),
    ],
  },
  Rows: {
    Row: [
      {
        ColData: [
          { value: "Acme Supply Co", id: "11" },
          { value: "100.00" }, { value: "" }, { value: "" }, { value: "" }, { value: "" },
          { value: "100.00" },
        ],
      },
      {
        type: "Section",
        Header: { ColData: [{ value: "Northwind Trading", id: "12" }, { value: "" }, { value: "" }, { value: "" }, { value: "" }, { value: "" }, { value: "" }] },
        Rows: {
          Row: [
            {
              ColData: [
                { value: "Northwind Trading", id: "12" },
                { value: "" }, { value: "200.00" }, { value: "" }, { value: "" }, { value: "" },
                { value: "200.00" },
              ],
            },
            {
              ColData: [
                { value: "Harbor Job", id: "13" },
                { value: "" }, { value: "" }, { value: "" }, { value: "" }, { value: "300.00" },
                { value: "300.00" },
              ],
            },
          ],
        },
        Summary: {
          ColData: [
            { value: "Total Northwind Trading" },
            { value: "" }, { value: "200.00" }, { value: "" }, { value: "" }, { value: "300.00" },
            { value: "500.00" },
          ],
        },
      },
      {
        ColData: [
          { value: "Summit Goods", id: "14" },
          { value: "50.00" }, { value: "" }, { value: "400.00" }, { value: "" }, { value: "" },
          { value: "450.00" },
        ],
      },
      {
        ColData: [
          { value: "Valley Outfitters", id: "15" },
          { value: "" }, { value: "" }, { value: "" }, { value: "350.00" }, { value: "" },
          { value: "350.00" },
        ],
      },
      {
        type: "Section",
        group: "GrandTotal",
        Summary: {
          ColData: [
            { value: "TOTAL" },
            { value: "150.00" }, { value: "200.00" }, { value: "400.00" }, { value: "350.00" }, { value: "300.00" },
            { value: "1400.00" },
          ],
        },
      },
    ],
  },
};

export const AP_DETAIL = {
  Header: {
    ReportName: "AgedPayableDetail",
    EndPeriod: "2026-06-30",
    Option: [{ Name: "report_date", Value: "2026-06-30" }],
  },
  Columns: {
    Column: [
      { ColTitle: "Date", ColType: "Date", MetaData: [{ Name: "ColKey", Value: "tx_date" }] },
      { ColTitle: "Transaction Type", ColType: "String", MetaData: [{ Name: "ColKey", Value: "txn_type" }] },
      { ColTitle: "Num", ColType: "String", MetaData: [{ Name: "ColKey", Value: "doc_num" }] },
      { ColTitle: "Vendor", ColType: "String", MetaData: [{ Name: "ColKey", Value: "vend_name" }] },
      { ColTitle: "Due Date", ColType: "Date", MetaData: [{ Name: "ColKey", Value: "due_date" }] },
      { ColTitle: "Amount", ColType: "Money", MetaData: [{ Name: "ColKey", Value: "subt_amount" }] },
      { ColTitle: "Open Balance", ColType: "Money", MetaData: [{ Name: "ColKey", Value: "subt_open_bal" }] },
    ],
  },
  Rows: {
    Row: [
      section("Current", [
        txn("2026-06-20", "Bill", "201", "B-1", "Acme Supply Co", "31", "2026-07-20", "100.00", "100.00"),
      ], "100.00"),
      section("1 - 30 days past due", [
        txn("2026-05-20", "Bill", "202", "B-2", "Northwind Trading", "32", "2026-06-19", "250.00", "200.00"),
        txn("2026-05-25", "Bill", "203", "B-3", "Acme Supply Co", "31", "2026-06-24", "50.00", "50.00"),
      ], "250.00"),
      section("91 or more days past due", [
        txn("2026-02-01", "Bill", "204", "B-4", "Northwind Trading", "32", "2026-03-03", "400.00", "400.00"),
      ], "400.00"),
      {
        type: "Section",
        group: "GrandTotal",
        Summary: {
          ColData: [{ value: "TOTAL" }, { value: "" }, { value: "" }, { value: "" }, { value: "" }, { value: "800.00" }, { value: "750.00" }],
        },
      },
    ],
  },
};

function txn(
  date: string, type: string, id: string, num: string, vendor: string, vendorId: string,
  due: string, amount: string, open: string
) {
  return {
    type: "Data",
    ColData: [
      { value: date },
      { value: type, id },
      { value: num },
      { value: vendor, id: vendorId },
      { value: due },
      { value: amount },
      { value: open },
    ],
  };
}

function section(label: string, rows: object[], open: string) {
  return {
    type: "Section",
    Header: { ColData: [{ value: label }, { value: "" }, { value: "" }, { value: "" }, { value: "" }, { value: "" }, { value: "" }] },
    Rows: { Row: rows },
    Summary: {
      ColData: [{ value: `Total for ${label}` }, { value: "" }, { value: "" }, { value: "" }, { value: "" }, { value: "" }, { value: open }],
    },
  };
}

export const CUSTOMER_SALES = {
  Header: { ReportName: "CustomerSales", StartPeriod: "2026-01-01", EndPeriod: "2026-06-30", ReportBasis: "Accrual" },
  Columns: {
    Column: [{ ColTitle: "", ColType: "Customer" }, money("Total", "total")],
  },
  Rows: {
    Row: [
      { ColData: [{ value: "Acme Supply Co", id: "11" }, { value: "200.00" }] },
      {
        type: "Section",
        Header: { ColData: [{ value: "Northwind Trading", id: "12" }, { value: "" }] },
        Rows: {
          Row: [
            { ColData: [{ value: "Northwind Trading", id: "12" }, { value: "100.00" }] },
            { ColData: [{ value: "Harbor Job", id: "13" }, { value: "150.00" }] },
          ],
        },
        Summary: { ColData: [{ value: "Total Northwind Trading" }, { value: "250.00" }] },
      },
      { ColData: [{ value: "Summit Goods", id: "14" }, { value: "500.00" }] },
      { ColData: [{ value: "Valley Outfitters", id: "15" }, { value: "-50.00" }] },
      {
        type: "Section",
        group: "GrandTotal",
        Summary: { ColData: [{ value: "TOTAL" }, { value: "900.00" }] },
      },
    ],
  },
};
