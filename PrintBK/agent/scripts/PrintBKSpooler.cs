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

        string[] rawFiles = Directory.GetFiles(pagesDir);
        var filesList = new System.Collections.Generic.List<string>();
        foreach (string f in rawFiles)
        {
            string ext = Path.GetExtension(f).ToLowerInvariant();
            if (ext == ".bmp" || ext == ".png" || ext == ".jpg" || ext == ".jpeg")
                filesList.Add(f);
        }
        string[] files = filesList.ToArray();
        Array.Sort(files, StringComparer.OrdinalIgnoreCase);
        if (files.Length == 0)
        {
            Console.Error.WriteLine("No BMP/PNG pages found in: " + pagesDir);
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
            // Collate copies in PrintPage loop directly so every Windows driver prints exact N copies in ONE fast spool job
            int copyCount = Math.Max(1, Math.Min(999, copies));
            pd.PrinterSettings.Copies = 1;

            string dLower = (duplexStr ?? "simplex").ToLowerInvariant();
            if (dLower == "duplexlong") pd.PrinterSettings.Duplex = Duplex.Vertical;
            else if (dLower == "duplexshort") pd.PrinterSettings.Duplex = Duplex.Horizontal;
            else pd.PrinterSettings.Duplex = Duplex.Simplex;

            bool isColor = (colorStr ?? "color").ToLowerInvariant() != "monochrome";
            PaperSize targetPaper = ResolvePaperSize(pd.PrinterSettings, paperStr);
            pd.DefaultPageSettings.Color = isColor;
            pd.DefaultPageSettings.Margins = new Margins(0, 0, 0, 0);
            pd.DefaultPageSettings.PaperSize = targetPaper;
            pd.PrinterSettings.DefaultPageSettings.PaperSize = targetPaper;

            // Preload page images once for fast collated multi-copy streaming (avoids N * file I/O per copy)
            bool paperInherentlyLandscape = targetPaper.Width > targetPaper.Height;
            bool[] isLandscapeCache = new bool[files.Length];
            Image[] cachedImages = new Image[files.Length];
            for (int fi = 0; fi < files.Length; fi++)
            {
                cachedImages[fi] = Image.FromFile(files[fi], false);
                isLandscapeCache[fi] = cachedImages[fi].Width > cachedImages[fi].Height;
            }
            pd.OriginAtMargins = false;
            pd.DefaultPageSettings.Landscape = paperInherentlyLandscape ? !isLandscapeCache[0] : isLandscapeCache[0];
            pd.PrintController = new StandardPrintController();

            int totalPrints = files.Length * copyCount;
            int pageIdx = 0;

            pd.QueryPageSettings += (sender, qe) =>
            {
                if (pageIdx < totalPrints)
                {
                    int srcIdx = pageIdx % files.Length;
                    qe.PageSettings.PaperSize = targetPaper;
                    qe.PageSettings.Landscape = paperInherentlyLandscape ? !isLandscapeCache[srcIdx] : isLandscapeCache[srcIdx];
                    qe.PageSettings.Color = isColor;
                    qe.PageSettings.Margins = new Margins(0, 0, 0, 0);
                }
            };

            pd.PrintPage += (sender, ev) =>
            {
                if (pageIdx >= totalPrints)
                {
                    ev.HasMorePages = false;
                    return;
                }
                int srcIdx = pageIdx % files.Length;
                var img = cachedImages[srcIdx];
                // Use VisibleClipBounds so physical printer hardware margins never shift or clip content into a corner
                RectangleF bounds = ev.Graphics.VisibleClipBounds;
                if (bounds.Width < 20f || bounds.Height < 20f)
                {
                    bounds = ev.PageBounds;
                }
                Image drawImg = img;
                bool disposeRotated = false;
                try
                {
                    bool boundsLandscape = bounds.Width > bounds.Height;
                    bool imgLandscape = drawImg.Width > drawImg.Height;
                    // If driver ignored Landscape flag on 4x6 photo paper, rotate 90 deg so the full sheet fills edge-to-edge centered
                    if (Math.Abs(bounds.Width - bounds.Height) > 5f && boundsLandscape != imgLandscape)
                    {
                        drawImg = (Image)img.Clone();
                        drawImg.RotateFlip(RotateFlipType.Rotate90FlipNone);
                        disposeRotated = true;
                    }
                    float scale = Math.Min(bounds.Width / drawImg.Width, bounds.Height / drawImg.Height);
                    float dw = drawImg.Width * scale;
                    float dh = drawImg.Height * scale;
                    float dx = bounds.X + (bounds.Width - dw) / 2f;
                    float dy = bounds.Y + (bounds.Height - dh) / 2f;
                    ev.Graphics.InterpolationMode = isColor ? InterpolationMode.HighQualityBicubic : InterpolationMode.HighQualityBilinear;
                    ev.Graphics.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    ev.Graphics.DrawImage(drawImg, dx, dy, dw, dh);
                }
                finally
                {
                    if (disposeRotated) drawImg.Dispose();
                }
                pageIdx++;
                ev.HasMorePages = pageIdx < totalPrints;
            };

            bool splitCopyJobs = copyCount > 1 && files.Length % 2 != 0 && pd.PrinterSettings.Duplex != Duplex.Simplex;
            try
            {
                if (splitCopyJobs)
                {
                    for (int c = 0; c < copyCount; c++)
                    {
                        pageIdx = 0;
                        totalPrints = files.Length;
                        pd.Print();
                    }
                }
                else
                {
                    pd.Print();
                }
            }
            finally
            {
                for (int fi = 0; fi < cachedImages.Length; fi++)
                {
                    if (cachedImages[fi] != null) cachedImages[fi].Dispose();
                }
            }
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
                if ((ps.Width >= 390 && ps.Width <= 410 && ps.Height >= 585 && ps.Height <= 615) ||
                    (ps.Height >= 390 && ps.Height <= 410 && ps.Width >= 585 && ps.Width <= 615))
                    return ps;
                string n = (ps.PaperName ?? "").ToLowerInvariant();
                if (n.Contains("4x6") || n.Contains("4 x 6") || n.Contains("4\"x6\"") || n.Contains("10x15") || n.Contains("10 x 15") || n.Contains("100x150") || n.Contains("hagaki") || n.Contains("postcard"))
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
