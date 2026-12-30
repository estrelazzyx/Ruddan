package main

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

const runtimeFile = "runtime/node/bin/node.exe"

func runnable(node entry) bool { return node.Size > 0 }

// Windows 的 FileMode 不表示谁可写。拒绝重解析点和允许其他普通账号写入的目录或文件。
func privateWindowsPath(path string, info fs.FileInfo) bool {
	attrs, ok := info.Sys().(*syscall.Win32FileAttributeData)
	if !ok || attrs.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return false
	}
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return false
	}
	sd, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT,
		windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return false
	}
	owner, _, err := sd.Owner()
	if err != nil || owner == nil || !owner.Equals(user.User.Sid) {
		return false
	}
	acl, _, err := sd.DACL()
	if err != nil || acl == nil {
		return false
	}
	const fileDeleteChild = 0x40
	const write = windows.GENERIC_WRITE | windows.GENERIC_ALL | windows.DELETE | windows.WRITE_DAC |
		windows.WRITE_OWNER | windows.FILE_WRITE_DATA | windows.FILE_APPEND_DATA |
		windows.FILE_WRITE_EA | windows.FILE_WRITE_ATTRIBUTES | fileDeleteChild
	for i := uint32(0); i < uint32(acl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if windows.GetAce(acl, i, &ace) != nil || ace == nil {
			return false
		}
		if ace.Header.AceType == windows.ACCESS_DENIED_ACE_TYPE {
			continue
		}
		if ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE {
			return false
		}
		if ace.Mask&write == 0 {
			continue
		}
		sid := (*windows.SID)(unsafe.Pointer(&ace.SidStart))
		if !sid.Equals(user.User.Sid) && !sid.IsWellKnown(windows.WinLocalSystemSid) &&
			!sid.IsWellKnown(windows.WinBuiltinAdministratorsSid) && !sid.IsWellKnown(windows.WinCreatorOwnerSid) {
			return false
		}
	}
	return true
}

func directoryPermissions(path string, info fs.FileInfo) bool { return privateWindowsPath(path, info) }

func filePermissions(path string, info fs.FileInfo, _ entry) bool {
	return privateWindowsPath(path, info)
}

func runNode(dir string, node string, args []string) error {
	// 参数直接传给 Node，保留空格和非 ASCII 路径，不经过 cmd.exe。
	cmd := exec.Command(node, args[1:]...)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	if err := cmd.Run(); err != nil {
		var failed *exec.ExitError
		if errors.As(err, &failed) {
			os.Exit(failed.ExitCode())
		}
		return err
	}
	// 等私有 Node 已完全退出，才能删除正在使用的可执行文件。
	if len(args) >= 3 && args[2] == "uninstall" {
		if err := os.RemoveAll(dir); err != nil {
			return fmt.Errorf("清理此版本失败，先关闭仍在使用它的终端再重试: %w", err)
		}
		fmt.Println("已移除此版本。")
	}
	return nil
}
