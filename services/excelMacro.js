// services/excelMacro.js — the Excel macro that sends the workbook to the CRM
// every time it's saved (Payment vouchers). It lives inside the company's own
// Excel file (ThisWorkbook), so nothing separate runs on the PC.
//
// Windows Excel 2013 or newer. The file must be saved as .xlsm (macro-enabled).
// Excel keeps the open file locked, so the macro saves a copy to the Windows
// temp folder, sends that and deletes it.
"use strict";

const MACRO = `Option Explicit
' ===== Skyup CRM: send this file to Payment vouchers every time it's saved =====
' Paste ALL of this into ThisWorkbook (Alt+F11, double-click ThisWorkbook), replacing anything there.
' Keep the key private.
Private Const SKYUP_URL As String = "__URL__"
Private Const SKYUP_KEY As String = "__KEY__"

Private Sub Workbook_AfterSave(ByVal Success As Boolean)
    If Success Then SkyupSendToCrm
End Sub

Private Sub SkyupSendToCrm()
    Dim tmp As String, ext As String, data() As Byte, body As Variant
    Dim f As Integer, http As Object, msg As String, stepName As String
    On Error GoTo Failed
    Application.StatusBar = "Skyup CRM: sending..."

    stepName = "copy"
    ext = LCase$(Mid$(Me.Name, InStrRev(Me.Name, ".") + 1))
    tmp = Environ$("TEMP") & "\\skyup_vouchers_copy." & ext
    Application.EnableEvents = False
    Me.SaveCopyAs tmp
    Application.EnableEvents = True

    stepName = "read"
    f = FreeFile
    Open tmp For Binary Access Read As #f
    ReDim data(0 To LOF(f) - 1)
    Get #f, , data
    Close #f
    f = 0
    Kill tmp
    body = data

    stepName = "connect"
    Set http = CreateObject("MSXML2.ServerXMLHTTP.6.0")
    http.setTimeouts 15000, 15000, 60000, 180000
    http.Open "POST", SKYUP_URL, False
    http.setRequestHeader "Content-Type", "application/octet-stream"
    http.setRequestHeader "x-sync-key", SKYUP_KEY
    http.setRequestHeader "x-file-name", SkyupEnc(Me.Name)
    http.setRequestHeader "x-pc-name", SkyupEnc(Environ$("COMPUTERNAME"))

    stepName = "send"
    http.send body

    If http.Status = 200 Then
        If InStr(http.responseText, """live"":true") > 0 Then
            Application.StatusBar = "Skyup CRM: sent at " & Format$(Now, "hh:mm") & " - vouchers updated"
        Else
            Application.StatusBar = "Skyup CRM: sent at " & Format$(Now, "hh:mm") & " (live sync is off in the dashboard)"
        End If
    Else
        Application.StatusBar = False
        MsgBox "The CRM did not take the file (" & http.Status & ")." & vbCrLf & vbCrLf & http.responseText, vbExclamation, "Skyup CRM"
    End If
    Exit Sub
Failed:
    msg = Err.Description
    Application.EnableEvents = True
    On Error Resume Next
    If f > 0 Then Close #f
    Application.StatusBar = False
    MsgBox "Skyup CRM: not sent at step '" & stepName & "'." & vbCrLf & msg & vbCrLf & vbCrLf & "Link: " & SKYUP_URL, vbExclamation, "Skyup CRM"
End Sub

Private Function SkyupEnc(ByVal s As String) As String
    Dim i As Long, c As String, out As String
    For i = 1 To Len(s)
        c = Mid$(s, i, 1)
        If c Like "[A-Za-z0-9._-]" Then out = out & c Else out = out & "%" & Right$("0" & Hex$(AscW(c) And &HFF), 2)
    Next i
    SkyupEnc = out
End Function
`;

/** The macro for one company (Windows line endings, as the VBA editor uses). */
function excelMacro({ url, key }) {
  return MACRO.replace("__URL__", String(url).replace(/"/g, "")).replace("__KEY__", String(key)).replace(/\r?\n/g, "\r\n");
}

module.exports = { excelMacro };
