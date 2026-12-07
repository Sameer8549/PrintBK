using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Printing;
using System.IO;

class PrintBKSpooler
{
    [STAThread]
    static int Main(string[] args)
    {
        string pagesDir = null;
        string printerName = null;
        string docTitle = "PrintBK Order";
        int copies = 1;
        string duplexStr = "simplex";
        string colorStr = "color";
        string paperStr = "A4";
        string outFile = null;

        for (int i = 0; i < args.Length; i++)
        {
            string a = args[i];
            if (a == "--pages-dir" && i + 1 < args.Length) pagesDir = args[++i];
            else if (a == "--printer" && i + 1 < args.Length) printerName = args[++i];
            else if (a == "--title" && i + 1 < args.Length) docTitle = args[++i];
            else if (a == "--copies" && i + 1 < args.Length) int.TryParse(args[++i], out copies);
            else if (a == "--duplex" && i + 1 < args.Length) duplexStr = args[++i];
            else if (a == "--color" && i + 1 < args.Length) colorStr = args[++i];
            else if (a == "--paper" && i + 1 < args.Length) paperStr = args[++i];
            else if (a == "--out-file" && i + 1 < args.Length) outFile = args[++i];
        }

        if (string.IsNullOrEmpty(pagesDir) || !Directory.Exists(pagesDir))
        {
            Console.Error.WriteLine("Pages dir missing: " + pagesDir);
            return 2;
        }

        string[] files = Directory.GetFiles(pagesDir, "*.png");
        Array.Sort(files, StringComparer.OrdinalIgnoreCase);
        if (files.Length == 0)
        {
            Console.Error.WriteLine("No PNG pages found in: " + pagesDir);
            return 3;
        }

        try
        {
            var pd = new PrintDocument();
            // Sets DOCINFO.lpszDocName cleanly BEFORE StartDocW so physical Canon/HP/Epson printers see ONLY Order #
            pd.DocumentName = string.IsNullOrWhiteSpace(docTitle) ? "PrintBK Order" : docTitle.Trim();
            if (!string.IsNullOrWhiteSpace(printerName))
            {
                pd.PrinterSettings.PrinterName = printerName;
            }
            if (!string.IsNullOrWhiteSpace(outFile))
            {
                pd.PrinterSettings.PrintToFile = true;
                pd.PrinterSettings.PrintFileName = outFile;
            }
            pd.PrinterSettings.Copies = (short)Math.Max(1, Math.Min(short.MaxValue, copies));

            string dLower = (duplexStr ?? "simplex").ToLowerInvariant();
            if (dLower == "duplexlong") pd.PrinterSettings.Duplex = Duplex.Vertical;
            else if (dLower == "duplexshort") pd.PrinterSettings.Duplex = Duplex.Horizontal;
            else pd.PrinterSettings.Duplex = Duplex.Simplex;

            bool isColor = (colorStr ?? "color").ToLowerInvariant() != "monochrome";
            pd.DefaultPageSettings.Color = isColor;
            pd.DefaultPageSettings.Margins = new Margins(0, 0, 0, 0);
            pd.DefaultPageSettings.PaperSize = ResolvePaperSize(pd.PrinterSettings, paperStr);

            using (var firstImg = Image.FromFile(files[0]))
            {
                pd.DefaultPageSettings.Landscape = firstImg.Width > firstImg.Height;
            }
            pd.PrintController = new StandardPrintController();

            int pageIdx = 0;

            pd.QueryPageSettings += (sender, qe) =>
            {
                if (pageIdx < files.Length)
                {
                    using (var p = Image.FromFile(files[pageIdx]))
                    {
                        qe.PageSettings.Landscape = p.Width > p.Height;
                    }
                    qe.PageSettings.Color = isColor;
                    qe.PageSettings.Margins = new Margins(0, 0, 0, 0);
                }
            };

            pd.PrintPage += (sender, ev) =>
            {
                if (pageIdx >= files.Length)
                {
                    ev.HasMorePages = false;
                    return;
                }
                using (var img = Image.FromFile(files[pageIdx]))
                {
                    Rectangle bounds = ev.PageBounds;
                    float scale = Math.Min((float)bounds.Width / img.Width, (float)bounds.Height / img.Height);
                    float dw = img.Width * scale;
                    float dh = img.Height * scale;
                    float dx = bounds.X + (bounds.Width - dw) / 2f;
                    float dy = bounds.Y + (bounds.Height - dh) / 2f;
                    ev.Graphics.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    ev.Graphics.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    ev.Graphics.DrawImage(img, dx, dy, dw, dh);
                }
                pageIdx++;
                ev.HasMorePages = pageIdx < files.Length;
            };

            pd.Print();
            return 0;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("PrintBKSpooler error: " + ex);
            return 1;
        }
    }

    static PaperSize ResolvePaperSize(PrinterSettings settings, string paperStr)
    {
        string target = (paperStr ?? "A4").Trim().ToLowerInvariant();
        if (target == "4x6")
        {
            foreach (PaperSize ps in settings.PaperSizes)
            {
                if (ps.Width == 400 && ps.Height == 600) return ps;
                string n = (ps.PaperName ?? "").ToLowerInvariant();
                if (n.Contains("4x6") || n.Contains("4 x 6") || n.Contains("10x15") || n.Contains("hagaki"))
                    return ps;
            }
            return new PaperSize("4x6", 400, 600);
        }
        if (target == "a3")
        {
            foreach (PaperSize ps in settings.PaperSizes)
                if (ps.Kind == PaperKind.A3) return ps;
            return new PaperSize("A3", 1169, 1654);
        }
        if (target == "legal")
        {
            foreach (PaperSize ps in settings.PaperSizes)
                if (ps.Kind == PaperKind.Legal) return ps;
            return new PaperSize("Legal", 850, 1400);
        }
        foreach (PaperSize ps in settings.PaperSizes)
            if (ps.Kind == PaperKind.A4) return ps;
        return new PaperSize("A4", 827, 1169);
    }
}
